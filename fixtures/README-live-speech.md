# Russian live speech fixtures

`eval_ru_live.mp4`, `eval_ru_live_music.mp4`, and `eval_ru_live_quiet.mp4` hold the same benchmark speech as the transcript under `ru_live` in [`e2e/eval/texts.json`](../e2e/eval/texts.json). Their expected bytes are listed in `live-speech.sha256`.

The speech is from the test split of [SOVA RuDevices](https://huggingface.co/datasets/bond005/sova_rudevices), prepared by SOVA.ai and published on Hugging Face by Ivan Bondarenko (`bond005`) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The selected utterances were resampled, joined with pauses, combined with a generated picture, and encoded to AAC in MP4. The music variant mixes in [HoliznaCC0’s CC0 music](../public/music/music.json). The quiet variant attenuates the speech by 26 dB.

CI checks the files against their SHA-256 manifest. The historical [`fetch-live-speech.mjs`](../scripts/fetch-live-speech.mjs) records the source and processing, and the checked-in copies keep CI independent of the dataset viewer’s scan limit.
