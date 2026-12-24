# Treinador de Wake-Word `"Chefia"` — Alô Chefia (`microWakeWord` v2)

Este diretório contém um notebook pronto para **Google Colab (GPU T4 gratuita)** que treina um modelo **INT8 streaming (`mixednet`, ~60 KB)** em **português brasileiro (PT-BR)** para ativar a **Alô Printer / Alô Voice** dizendo **`"Chefia"`** (ou **`"Alô Chefia"`** trocando 1 linha).

Por ser um modelo TFLite Micro minúsculo, ele roda tanto na **LilyGO T-Display-S3 (16 MB)** quanto no **ESP32-S3 SuperMini (4 MB Flash / 2 MB PSRAM)**!

---

## Como treinar (~35 a 50 minutos)

1. Abra o [Google Colab](https://colab.research.google.com/).
2. Clique em **Arquivo → Fazer upload de notebook** e envie o arquivo:
   - [`treinar_wakeword_chefia.ipynb`](./treinar_wakeword_chefia.ipynb)
3. Ative a GPU gratuita:
   - **Ambiente de execução → Alterar o tipo de ambiente de execução → GPU T4 → Salvar**.
4. Execute as células **na ordem (de 1 a 11)**.
   - *(Dica: na **Célula 4** — opcional — você pode subir de 5 a 15 gravações curtas do celular de pessoas da equipe falando `"Chefia"` em ambientes diferentes. Isso aumenta muito a taxa de acerto na cozinha real!)*
5. Se quiser treinar **`"Alô Chefia"`** em vez de **`"Chefia"`**, descomente o preset na **Célula 2** antes de rodar (4 sílabas geram ainda menos falso positivo em cozinha movimentada).
6. Ao final da **Célula 11**, o Colab baixa automaticamente o pacote:
   - **`chefia_esp32_pack.zip`** contendo:
     - `chefia.tflite` *(modelo quantizado INT8 streaming)*
     - `chefia.json` *(manifesto `microWakeWord` v2 com `probability_cutoff` e `sliding_window_size`)*
     - `wakeword_model.h` *(array C++ `g_wakeword_model_data[]` pronto para incluir direto no firmware ESP32-S3)*

---

## Próximo passo após o download

Coloque o arquivo **`wakeword_model.h`** (e o `chefia.tflite` / `chefia.json`) dentro de `esp32-agent/` e avise aqui no chat para trocarmos o wake-word `"Hi ESP"` (`ESP_SR`) pelo **`"Chefia"` (`TFLiteMicro`)** no firmware!
