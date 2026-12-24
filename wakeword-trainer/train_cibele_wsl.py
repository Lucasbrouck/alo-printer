#!/usr/bin/env python3
"""
Local CLI trainer for microWakeWord v2 INT8 streaming model: "cibele" (PT-BR).
Runs inside WSL2 Ubuntu (~/mww-cibele) with zero sudo and zero external TTS APIs.
Exports cibele.tflite, cibele.json, wakeword_model.h, and cibele_esp32_pack.zip
to /mnt/c/Users/lucas/Downloads/Alô printer/wakeword-trainer/output/.
"""

import inspect
import io
import json
import os
import random
import shutil
import subprocess
import sys
import tarfile
import urllib.request
import wave
import zipfile
from pathlib import Path

import numpy as np
import soundfile as sf
import yaml
from scipy.signal import resample
from tqdm import tqdm

# Work directory inside WSL2 native ext4 filesystem (fast I/O for mmap/training)
WORK_DIR = Path.home() / "mww-cibele"
OUT_EXPORT_DIR = Path("/mnt/c/Users/lucas/Downloads/Alô printer/wakeword-trainer/output")

WAKE_WORD_NAME = "cibele"
POSITIVE_PHRASES = ["Cibele", "Cibele!", "Cibele?"]
TARGET_POSITIVE_SAMPLES = 1500
TARGET_HARD_NEGATIVES = 350

PIPER_PT_BR_VOICES = ["cadu", "edresson", "faber", "jeff"]
BASE_HF_PIPER = "https://huggingface.co/rhasspy/piper-voices/resolve/main/pt/pt_BR"

HARD_NEGATIVE_PHRASES = [
    "cebola",
    "cabelo",
    "beleza",
    "panela",
    "tigela",
    "canela",
    "tabela",
    "libera",
    "recebe",
    "cerveja",
    "bela",
    "sibila",
    "etiqueta",
    "cozinha",
    "frango",
    "molho",
    "pedido",
    "valeu",
    "obrigado",
    "chefia",
    "chefe",
]


def download_file(url: str, dst: Path) -> None:
    if dst.exists() and dst.stat().st_size > 1000:
        return
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(dst.suffix + ".part")
    print(f"[DL] {url} -> {dst}", flush=True)
    urllib.request.urlretrieve(url, tmp)
    tmp.replace(dst)


def pitch_shift_and_resample_16k(pcm_int16: np.ndarray, orig_sr: int, semitones: float) -> np.ndarray:
    ratio = 2.0 ** (semitones / 12.0)
    eff_sr = orig_sr * ratio
    target_len = max(1600, int(round(len(pcm_int16) * 16000.0 / eff_sr)))
    shifted = resample(pcm_int16.astype(np.float32), target_len)
    max_abs = float(np.max(np.abs(shifted))) if len(shifted) else 0.0
    if max_abs > 100.0:
        shifted = shifted * (28000.0 / max_abs)
    return np.clip(shifted, -32768, 32767).astype(np.int16)


def to_mono_16k_wav(audio: np.ndarray, orig_sr: int, dst: Path) -> None:
    if audio.ndim > 1:
        audio = np.mean(audio, axis=1)
    if audio.size == 0:
        return
    if orig_sr != 16000:
        target_len = max(1, int(round(len(audio) * 16000.0 / orig_sr)))
        audio = resample(audio.astype(np.float32), target_len)
    pcm16 = np.clip(audio * 32767.0, -32768, 32767).astype(np.int16)
    with wave.open(str(dst), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(pcm16.tobytes())


def stage1_download_piper_voices() -> dict:
    from piper.voice import PiperVoice

    voices_dir = WORK_DIR / "piper_voices"
    voices_dir.mkdir(parents=True, exist_ok=True)
    loaded = {}
    for v in PIPER_PT_BR_VOICES:
        onnx_path = voices_dir / f"pt_BR-{v}-medium.onnx"
        json_path = voices_dir / f"pt_BR-{v}-medium.onnx.json"
        download_file(f"{BASE_HF_PIPER}/{v}/medium/pt_BR-{v}-medium.onnx", onnx_path)
        download_file(f"{BASE_HF_PIPER}/{v}/medium/pt_BR-{v}-medium.onnx.json", json_path)
        loaded[v] = PiperVoice.load(str(onnx_path), config_path=str(json_path))
    print(f"[STAGE 1] Loaded {len(loaded)} Piper pt_BR voices.", flush=True)
    return loaded


def synthesize_piper_wav(
    loaded_voices: dict,
    text: str,
    voice_name: str,
    out_wav: Path,
    length_scale: float = 1.0,
    noise_scale: float = 0.667,
    noise_w: float = 0.8,
    semitones: float = 0.0,
) -> None:
    voice = loaded_voices[voice_name]
    tmp_wav = out_wav.with_suffix(".tmp.wav")
    sig = inspect.signature(voice.synthesize)
    with wave.open(str(tmp_wav), "wb") as wf:
        if "syn_config" in sig.parameters or hasattr(voice, "synthesize_wav"):
            try:
                from piper.config import SynthesisConfig
                sc = SynthesisConfig(
                    length_scale=length_scale,
                    noise_scale=noise_scale,
                    noise_w_scale=noise_w,
                )
                voice.synthesize_wav(text, wf, syn_config=sc)
            except Exception:
                voice.synthesize(text, wf)
        else:
            kwargs = {}
            if "length_scale" in sig.parameters:
                kwargs["length_scale"] = length_scale
            if "noise_scale" in sig.parameters:
                kwargs["noise_scale"] = noise_scale
            if "noise_w" in sig.parameters:
                kwargs["noise_w"] = noise_w
            voice.synthesize(text, wf, **kwargs)

    with wave.open(str(tmp_wav), "rb") as rf:
        orig_sr = rf.getframerate()
        raw = rf.readframes(rf.getnframes())
    tmp_wav.unlink(missing_ok=True)

    pcm = np.frombuffer(raw, dtype=np.int16)
    pcm16k = pitch_shift_and_resample_16k(pcm, orig_sr, semitones)
    with wave.open(str(out_wav), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(pcm16k.tobytes())


def stage2_generate_positives(loaded_voices: dict) -> None:
    out_dir = WORK_DIR / "generated_samples"
    out_dir.mkdir(parents=True, exist_ok=True)
    existing = len(list(out_dir.glob("piper_*.wav")))
    if existing >= TARGET_POSITIVE_SAMPLES:
        print(f"[STAGE 2] Skip: {existing} positive samples already exist.", flush=True)
        return

    random.seed(42)
    semitones_list = [-4.0, -2.5, -1.0, 0.0, 1.5, 3.0, 4.5, 6.0, 7.0, 8.0]
    length_scales = [0.78, 0.88, 0.96, 1.04, 1.14, 1.25]
    for idx in tqdm(range(TARGET_POSITIVE_SAMPLES), desc="Positivos Cibele"):
        out_wav = out_dir / f"piper_{idx:05d}.wav"
        if out_wav.exists() and out_wav.stat().st_size > 1000:
            continue
        synthesize_piper_wav(
            loaded_voices=loaded_voices,
            text=random.choice(POSITIVE_PHRASES),
            voice_name=random.choice(PIPER_PT_BR_VOICES),
            out_wav=out_wav,
            length_scale=random.choice(length_scales),
            noise_scale=random.uniform(0.40, 0.95),
            noise_w=random.uniform(0.50, 1.00),
            semitones=random.choice(semitones_list),
        )
    print(f"[STAGE 2] Generated {len(list(out_dir.glob('*.wav')))} positive samples.", flush=True)


def stage3_generate_hard_negatives(loaded_voices: dict) -> None:
    out_dir = WORK_DIR / "hard_negatives_ptbr"
    out_dir.mkdir(parents=True, exist_ok=True)
    existing = len(list(out_dir.glob("neg_*.wav")))
    if existing >= TARGET_HARD_NEGATIVES:
        print(f"[STAGE 3] Skip: {existing} hard negative samples already exist.", flush=True)
        return

    random.seed(123)
    for idx in tqdm(range(TARGET_HARD_NEGATIVES), desc="Negativos PT-BR"):
        out_wav = out_dir / f"neg_{idx:05d}.wav"
        if out_wav.exists() and out_wav.stat().st_size > 1000:
            continue
        synthesize_piper_wav(
            loaded_voices=loaded_voices,
            text=random.choice(HARD_NEGATIVE_PHRASES),
            voice_name=random.choice(PIPER_PT_BR_VOICES),
            out_wav=out_wav,
            length_scale=random.uniform(0.85, 1.18),
            noise_scale=random.uniform(0.45, 0.85),
            noise_w=random.uniform(0.55, 0.95),
            semitones=random.choice([-3.0, -1.5, 0.0, 1.5, 3.5, 5.5]),
        )
    print(f"[STAGE 3] Generated {len(list(out_dir.glob('*.wav')))} hard negatives.", flush=True)


def stage4_download_augmentation_data() -> None:
    from concurrent.futures import ThreadPoolExecutor, as_completed
    import imageio_ffmpeg
    import pyarrow.parquet as pq

    ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()

    # 1. MIT RIR (270 ready-made 16kHz WAVs straight from HuggingFace API — zero datasets bug)
    rir_dir = WORK_DIR / "mit_rirs"
    rir_dir.mkdir(parents=True, exist_ok=True)
    if len(list(rir_dir.glob("*.wav"))) < 200:
        print("[STAGE 4] Listing & downloading MIT RIR 16kHz WAVs...", flush=True)
        api_url = "https://huggingface.co/api/datasets/davidscripka/MIT_environmental_impulse_responses/tree/main/16khz"
        with urllib.request.urlopen(api_url, timeout=30) as resp:
            entries = json.loads(resp.read().decode("utf-8"))
        base_rir = "https://huggingface.co/datasets/davidscripka/MIT_environmental_impulse_responses/resolve/main/"
        wav_entries = [e["path"] for e in entries if e.get("path", "").endswith(".wav")]

        def _dl_rir(rel_path: str) -> bool:
            dst = rir_dir / Path(rel_path).name
            if dst.exists() and dst.stat().st_size > 100:
                return True
            download_file(base_rir + rel_path, dst)
            return True

        with ThreadPoolExecutor(max_workers=8) as ex:
            futs = [ex.submit(_dl_rir, p) for p in wav_entries]
            for _ in tqdm(as_completed(futs), total=len(futs), desc="MIT RIR"):
                pass

    # 2. AudioSet bal_train/00.parquet (extract up to 600 diverse 16kHz clips)
    audioset_16k = WORK_DIR / "audioset_16k"
    audioset_16k.mkdir(parents=True, exist_ok=True)
    if len(list(audioset_16k.glob("*.wav"))) < 100:
        as_dir = WORK_DIR / "audioset"
        as_dir.mkdir(parents=True, exist_ok=True)
        pq_path = as_dir / "00.parquet"
        download_file(
            "https://huggingface.co/datasets/agkphysics/AudioSet/resolve/main/data/bal_train/00.parquet",
            pq_path,
        )
        print("[STAGE 4] Decoding AudioSet 00.parquet (up to 600 clips)...", flush=True)
        pf = pq.ParquetFile(pq_path)
        saved = 0
        max_clips = 600
        for batch in pf.iter_batches(batch_size=32, columns=["video_id", "audio"]):
            py = batch.to_pydict()
            for vid, audio_obj in zip(py["video_id"], py["audio"]):
                if saved >= max_clips:
                    break
                dst = audioset_16k / f"{vid}.wav"
                if dst.exists() and dst.stat().st_size > 1000:
                    saved += 1
                    continue
                try:
                    raw_bytes = audio_obj.get("bytes") if isinstance(audio_obj, dict) else None
                    if not raw_bytes:
                        continue
                    data, sr = sf.read(io.BytesIO(raw_bytes), dtype="float32")
                    to_mono_16k_wav(data, sr, dst)
                    saved += 1
                except Exception as exc:
                    print(f"[WARN] AudioSet skip {vid}: {exc}", flush=True)
            if saved >= max_clips:
                break

    # 3. FMA extra-small
    fma_16k = WORK_DIR / "fma_16k"
    fma_16k.mkdir(parents=True, exist_ok=True)
    if len(list(fma_16k.glob("*.wav"))) < 50:
        fma_dir = WORK_DIR / "fma"
        fma_dir.mkdir(parents=True, exist_ok=True)
        zip_path = fma_dir / "fma_xs.zip"
        download_file(
            "https://huggingface.co/datasets/mchl914/fma_xsmall/resolve/main/fma_xs.zip",
            zip_path,
        )
        mp3s = list(fma_dir.glob("**/*.mp3"))
        if not mp3s:
            print("[STAGE 4] Extracting fma_xs.zip...", flush=True)
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(fma_dir)
            mp3s = list(fma_dir.glob("**/*.mp3"))
        for p in tqdm(mp3s, desc="FMA 16kHz"):
            dst = fma_16k / (p.stem + ".wav")
            if dst.exists():
                continue
            try:
                subprocess.run(
                    [
                        ffmpeg_exe,
                        "-nostdin",
                        "-y",
                        "-loglevel",
                        "error",
                        "-i",
                        str(p),
                        "-ar",
                        "16000",
                        "-ac",
                        "1",
                        "-sample_fmt",
                        "s16",
                        str(dst),
                    ],
                    check=True,
                )
            except Exception as exc:
                print(f"[WARN] FMA skip {p.name}: {exc}", flush=True)

    print(
        f"[STAGE 4] MIT_RIR={len(list(rir_dir.glob('*.wav')))} | "
        f"AudioSet={len(list(audioset_16k.glob('*.wav')))} | "
        f"FMA={len(list(fma_16k.glob('*.wav')))}",
        flush=True,
    )


def stage5_generate_spectrograms() -> None:
    from microwakeword.audio.augmentation import Augmentation
    from microwakeword.audio.clips import Clips
    from microwakeword.audio.spectrograms import SpectrogramGeneration
    from mmap_ninja.ragged import RaggedMmap

    augmenter = Augmentation(
        augmentation_duration_s=3.2,
        augmentation_probabilities={
            "SevenBandParametricEQ": 0.1,
            "TanhDistortion": 0.1,
            "PitchShift": 0.1,
            "BandStopFilter": 0.1,
            "AddColorNoise": 0.1,
            "AddBackgroundNoise": 0.75,
            "Gain": 1.0,
            "RIR": 0.5,
        },
        impulse_paths=[str(WORK_DIR / "mit_rirs")],
        background_paths=[str(WORK_DIR / "fma_16k"), str(WORK_DIR / "audioset_16k")],
        background_min_snr_db=-5,
        background_max_snr_db=10,
        min_jitter_s=0.195,
        max_jitter_s=0.205,
    )

    def build(input_dir: Path, output_dir: Path) -> None:
        clips = Clips(
            input_directory=str(input_dir),
            file_pattern="*.wav",
            max_clip_duration_s=None,
            remove_silence=False,
            random_split_seed=10,
            split_count=0.1,
        )
        for split in ["training", "validation", "testing"]:
            mmap_dir = output_dir / split / "wakeword_mmap"
            if mmap_dir.exists() and any(mmap_dir.iterdir()):
                print(f"[STAGE 5] Skip existing {mmap_dir}", flush=True)
                continue
            mmap_dir.parent.mkdir(parents=True, exist_ok=True)
            if split == "training":
                split_name, rep, slide = "train", 2, 10
            elif split == "validation":
                split_name, rep, slide = "validation", 1, 10
            else:
                split_name, rep, slide = "test", 1, 1
            spec = SpectrogramGeneration(
                clips=clips,
                augmenter=augmenter,
                slide_frames=slide,
                step_ms=10,
            )
            print(f"[STAGE 5] Building {mmap_dir}...", flush=True)
            RaggedMmap.from_generator(
                out_dir=str(mmap_dir),
                sample_generator=spec.spectrogram_generator(split=split_name, repeat=rep),
                batch_size=100,
                verbose=True,
            )

    build(WORK_DIR / "generated_samples", WORK_DIR / "generated_augmented_features")
    build(WORK_DIR / "hard_negatives_ptbr", WORK_DIR / "hard_negatives_features")
    print("[STAGE 5] Spectrograms done.", flush=True)


def stage6_download_negative_datasets() -> None:
    neg_dir = WORK_DIR / "negative_datasets"
    neg_dir.mkdir(parents=True, exist_ok=True)
    base = "https://huggingface.co/datasets/kahrendt/microwakeword/resolve/main"
    for fname in ["dinner_party.zip", "dinner_party_eval.zip", "no_speech.zip", "speech.zip"]:
        folder_name = fname.replace(".zip", "")
        if (neg_dir / folder_name).exists():
            print(f"[STAGE 6] Skip existing {folder_name}", flush=True)
            continue
        zip_path = neg_dir / fname
        download_file(f"{base}/{fname}", zip_path)
        print(f"[STAGE 6] Extracting {fname}...", flush=True)
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(neg_dir)
    print("[STAGE 6] Negative datasets ready.", flush=True)


def stage7_write_yaml() -> Path:
    cfg = {
        "window_step_ms": 10,
        "train_dir": str(WORK_DIR / "trained_models" / "wakeword"),
        "features": [
            {
                "features_dir": str(WORK_DIR / "generated_augmented_features"),
                "sampling_weight": 2.0,
                "penalty_weight": 1.0,
                "truth": True,
                "truncation_strategy": "truncate_start",
                "type": "mmap",
            },
            {
                "features_dir": str(WORK_DIR / "hard_negatives_features"),
                "sampling_weight": 5.0,
                "penalty_weight": 1.0,
                "truth": False,
                "truncation_strategy": "random",
                "type": "mmap",
            },
            {
                "features_dir": str(WORK_DIR / "negative_datasets" / "speech"),
                "sampling_weight": 10.0,
                "penalty_weight": 1.0,
                "truth": False,
                "truncation_strategy": "random",
                "type": "mmap",
            },
            {
                "features_dir": str(WORK_DIR / "negative_datasets" / "dinner_party"),
                "sampling_weight": 10.0,
                "penalty_weight": 1.0,
                "truth": False,
                "truncation_strategy": "random",
                "type": "mmap",
            },
            {
                "features_dir": str(WORK_DIR / "negative_datasets" / "no_speech"),
                "sampling_weight": 5.0,
                "penalty_weight": 1.0,
                "truth": False,
                "truncation_strategy": "random",
                "type": "mmap",
            },
        ],
        # Omit dinner_party_eval (truncation_strategy="split" expands ~6.2 GB in RAM and OOMs WSL2 7.6 GiB)
        "training_steps": [6000],
        "positive_class_weight": [1],
        "negative_class_weight": [20],
        "learning_rates": [0.001],
        "batch_size": 128,
        "time_mask_max_size": [0],
        "time_mask_count": [0],
        "freq_mask_max_size": [0],
        "freq_mask_count": [0],
        "eval_step_interval": 500,
        "clip_duration_ms": 1500,
        "target_minimization": 0.9,
        "minimization_metric": None,
        "maximization_metric": "auc",
    }
    yaml_path = WORK_DIR / "training_parameters.yaml"
    yaml_path.write_text(yaml.dump(cfg), encoding="utf-8")
    print(f"[STAGE 7] Wrote {yaml_path}", flush=True)
    return yaml_path


def stage8_train(yaml_path: Path) -> Path:
    cmd = [
        sys.executable,
        "-m",
        "microwakeword.model_train_eval",
        f"--training_config={yaml_path}",
        "--train",
        "1",
        "--restore_checkpoint",
        "1",
        "--test_tf_nonstreaming",
        "0",
        "--test_tflite_nonstreaming",
        "0",
        "--test_tflite_nonstreaming_quantized",
        "0",
        "--test_tflite_streaming",
        "0",
        "--test_tflite_streaming_quantized",
        "1",
        "--use_weights",
        "best_weights",
        "mixednet",
        "--pointwise_filters",
        "64,64,64,64",
        "--repeat_in_block",
        "1, 1, 1, 1",
        "--mixconv_kernel_sizes",
        "[5], [7,11], [9,15], [23]",
        "--residual_connection",
        "0,0,0,0",
        "--first_conv_filters",
        "32",
        "--first_conv_kernel_size",
        "5",
        "--stride",
        "3",
    ]
    print("[STAGE 8] Starting training:", " ".join(cmd), flush=True)
    subprocess.run(cmd, cwd=str(WORK_DIR), check=True)
    tflite = WORK_DIR / "trained_models" / "wakeword" / "tflite_stream_state_internal_quant" / "stream_state_internal_quant.tflite"
    if not tflite.exists():
        raise FileNotFoundError(f"Expected output model not found: {tflite}")
    return tflite


def stage9_export(src_tflite: Path) -> None:
    OUT_EXPORT_DIR.mkdir(parents=True, exist_ok=True)
    out_tflite = OUT_EXPORT_DIR / f"{WAKE_WORD_NAME}.tflite"
    out_json = OUT_EXPORT_DIR / f"{WAKE_WORD_NAME}.json"
    out_header = OUT_EXPORT_DIR / "wakeword_model.h"
    out_zip = OUT_EXPORT_DIR / f"{WAKE_WORD_NAME}_esp32_pack.zip"

    shutil.copyfile(src_tflite, out_tflite)
    model_bytes = out_tflite.read_bytes()

    manifest = {
        "type": "micro",
        "wake_word": WAKE_WORD_NAME.title(),
        "author": "Alo Chefia",
        "website": "https://alochefia.com.br",
        "model": f"{WAKE_WORD_NAME}.tflite",
        "trained_languages": ["pt-BR"],
        "version": 2,
        "micro": {
            "probability_cutoff": 0.90,
            "sliding_window_size": 5,
            "feature_step_size": 10,
            "tensor_arena_size": 32768,
            "minimum_esphome_version": "2024.7.0",
        },
    }
    out_json.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    hex_lines = [
        "  " + ", ".join(f"0x{b:02x}" for b in model_bytes[i : i + 12])
        for i in range(0, len(model_bytes), 12)
    ]
    header = (
        "#pragma once\n"
        "#include <cstddef>\n\n"
        f"// microWakeWord v2 INT8 streaming model: {WAKE_WORD_NAME}\n"
        f"// Size: {len(model_bytes)} bytes\n"
        "alignas(16) const unsigned char g_wakeword_model_data[] = {\n"
        + ",\n".join(hex_lines)
        + "\n};\n"
        f"const size_t g_wakeword_model_len = {len(model_bytes)};\n"
    )
    out_header.write_text(header, encoding="utf-8")

    with zipfile.ZipFile(out_zip, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.write(out_tflite, arcname=out_tflite.name)
        zf.write(out_json, arcname=out_json.name)
        zf.write(out_header, arcname=out_header.name)

    print(
        f"[STAGE 9] EXPORTED!\n"
        f"  {out_tflite} ({len(model_bytes):,} bytes)\n"
        f"  {out_json}\n"
        f"  {out_header}\n"
        f"  {out_zip} ({out_zip.stat().st_size:,} bytes)",
        flush=True,
    )


def main() -> None:
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    os.chdir(WORK_DIR)
    voices = stage1_download_piper_voices()
    stage2_generate_positives(voices)
    stage3_generate_hard_negatives(voices)
    stage4_download_augmentation_data()
    stage5_generate_spectrograms()
    stage6_download_negative_datasets()
    yaml_path = stage7_write_yaml()
    tflite = stage8_train(yaml_path)
    stage9_export(tflite)


if __name__ == "__main__":
    main()
