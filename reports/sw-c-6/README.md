# SW-C-6 · «Вырезать фон» на фрактале

L2, 2026-11-30, Mac, production build `7d69ef68b14fa105a20ddd2996bf82a2c49b9e4c`, Playwright WebKit и Chromium. Состояние — воспроизведена.

В 9:16 проекте добавили `fixtures/photo.png`, выбрали клип и нажали «Вырезать фон». Кнопка стала нажатой, редактор показал «Background removed. Works best with people in the frame.» Средняя абсолютная разница RGB между кадрами до и после на отметке 1,5 с, в шкале 0–255.

| Движок | Превью | Фото JPEG | Кадр MP4 |
| --- | ---: | ---: | ---: |
| WebKit | 76,14 | 76,39 | 76,52 |
| Chromium | 75,63 | 75,89 | 75,79 |

После вырезания разница превью с обоими экспортами ≤0,43. `ffprobe` и `ffmpeg` проверили реальный MP4, 720×1280, H.264 30 кадров/с, 90 кадров, AAC, около 3 с. На обоих движках прошли «background removal leaves clean edges» и V-103 с градиентом без людей и портретом с человеком. Одноразовый тест ожидаемого поведения на фрактале упал в обоих движках: вместо «No person found» была нажата кнопка и показано сообщение об удалении фона.

## Причина

`personSeen` в `src/engine/visionCore.ts` проверяет, занимает ли маска с уверенностью выше 0,5 больше 1% кадра. Сама модель MediaPipe Selfie Segmenter выдала фракталу крупный связный передний план. Измерили сырой выход модели на CPU, уменьшив длинную сторону до 512 px, как для входа рабочего потока. Таблица показывает долю кадра в процентах, диапазон двух движков.

| Вход | Вся маска >0,5 | Крупнейшая 4-связная область >0,5 | Крупнейшая 4-связная область >0,9 |
| --- | ---: | ---: | ---: |
| Фрактал | 27,43–27,86 | 27,38–27,80 | 13,06–13,57 |
| Портрет | 54,65–54,66 | 54,65–54,66 | 53,66–53,67 |
| `walk.mp4`, 0,5 с | 18,32–18,34 | 18,32–18,33 | 16,84–16,91 |
| Группа `crowd.png` | 35,98–36,07 | 12,32–12,39 | 10,76–10,77 |

При пороге уверенности 0,5 увеличение минимальной площади отсекает и человека в `walk.mp4`. Порог площади крупнейшей связной области выше фрактала отсекает группу при уверенности 0,5 и 0,9. Портрет, `walk.mp4` и `crowd.png` собраны из одного исходного снимка. Для проверки другого алгоритма нужен набор разных людей, ракурсов, масштабов и сцен без людей. Результат модели ограничен её задачей сегментации портретов. [Карточка модели](https://huggingface.co/litert-community/MediaPipe-ImageSegmenter-Selfie-Square)

В отдельной пробе DeepLab-v3 при той же подготовке дал для класса `person` 0% на фрактале, 54,20–54,26% на портрете, 19,34–19,36% в `walk.mp4` и 19,65–20,24% в группе. Это проверка кандидата на дополнительное подтверждение наличия человека. У модели 2,78 МБ, клипы и фото на iPhone с ней не проверялись. [Карточка DeepLab-v3](https://huggingface.co/litert-community/MediaPipe-ImageSegmenter-DeepLab-V3)

## Воспроизведение на сборке с дефектом

Собрать проект и поднять production preview на порту 4359. Нужны обычные e2e-фикстуры и FFmpeg. Временная копия пробы проверяет наличие дефекта и измеряет его эффект. Обычные тесты сохраняют прежние ожидания.

```sh
npm run build
npx vite preview --port 4359 --strictPort
```

```sh
mkdir -p e2e/sw-c-6
cp reports/sw-c-6/cutout-probe.spec.ts e2e/sw-c-6/cutout-probe.spec.ts
E2E_SLOTS=1 E2E_URL=http://localhost:4359/ sh scripts/e2e-slot.sh npx playwright test e2e/sw-c-6/cutout-probe.spec.ts --workers=1 --retries=0
rm e2e/sw-c-6/cutout-probe.spec.ts
```

Для отдельного прогона модели установите `CUTOUT_DEEPLAB` в абсолютный путь к `deeplab_v3.tflite` версии 1 (SHA-256 `ff36e24d40547fe9e645e2f4e8745d1876d6e38b332d39a82f0bf0f5d1d561b3`) и добавьте `--grep 'Measure raw selfie masks'`. [Вес модели](https://storage.googleapis.com/mediapipe-models/image_segmenter/deeplab_v3/float32/1/deeplab_v3.tflite)

## Исправление 2026-12-03

Cutout проверяет наличие класса `person` от DeepLab-v3 при включении эффекта. Для фото проверяется один кадр, для видео — до трёх прежних проб с ранним выходом. При отказе проверка оставляет клип без изменений. Для построения масок в редакторе и обоих экспортах используется прежний Selfie Segmenter. Модель DeepLab загружается с сайта по запросу, переиспользует тот же WASM-файл и кешируется после первого использования. Её рабочий поток освобождается после проверки. Новый вес: 2 780 176 байт (SHA-256 выше). [Apache 2.0](../../public/licenses/mediapipe-deeplab-v3.txt).

Красный контроль на production build `11ac74e`: WebKit и Chromium показали `Background removed. Works best with people in the frame.` вместо `No person found in this clip, so the background stays.`. В тесте сравниваются превью, JPEG и кадр MP4 до и после попытки Cutout с порогом <1 по шкале RGB 0–255. Контрольные изображения проверяют группу и разные реальные лица и позы, а также кошку без людей. Дополнительные JPEG уменьшены до ширины 384 px из scikit-image 0.25.2. `astronaut.jpg` — снимок NASA, public domain, `camera.jpg` — Lav Varshney, CC0, `chelsea.jpg` — Stefan van der Walt, CC0. [Источники и лицензии файлов](https://scikit-image.org/docs/0.25.x/api/skimage.data.html).

Production build после правки. Средняя абсолютная разница до и после попытки Cutout:

| Движок | Превью | JPEG | Кадр MP4 |
| --- | ---: | ---: | ---: |
| WebKit | 0,000 | 0,180 | 0,001 |
| Chromium | 0,000 | 0,249 | 0,037 |

Оба файла полностью декодировались, ffprobe показал H.264 720×1280, 30 fps, 90 кадров, AAC и длительность 3,007–3,028 с. WebKit прошёл Q-13 (видео 2×, вырез на наложении, повторное включение) и контроль фотографии: 86 % белого фона стало тёмным, 100 % тёмных пикселей костюма сохранено. Chromium прошёл V-103, проверку края и новые сценарии с группой, астронавтом и человеком в профиль. Широкий тест истории на Chromium остановился при выборе клипа перед «Скрыть лица», уже после успешного Cutout. Последние прогоны Chromium прерваны для освобождения общего слота. Новое включение Cutout без сети после кеширования модели не проверялось.

### Независимая проверка

Собрать текущий коммит и поднять production preview:

```sh
npm run build
npx vite preview --port 4359 --strictPort
```

В другом терминале:

```sh
E2E_SLOTS=1 E2E_URL=http://localhost:4359/ sh scripts/e2e-slot.sh npx playwright test \
  e2e/qa-cutout-person.spec.ts e2e/qa-verify-cutout.spec.ts e2e/qa-video-ai.spec.ts e2e/editor.spec.ts \
  --grep 'Cutout|cut-out|background removal' --grep-invert 'history and persistence' --workers=1 --retries=0
npm run check
npm run lint
```

Для красного контроля перенести только `e2e/qa-cutout-person.spec.ts` из исправления на ветку от `11ac74e`, собрать её и запустить ту же команду с одним файлом и `--grep SW-C-6`. Нужны `photo.png`, `person.jpg`, `crowd.png`, `walk.mp4` и `landscape.mp4` из `scripts/make-fixtures.sh`, FFmpeg и браузеры Playwright. Физические телефоны и суммарный расход памяти на них остаются непроверенными.
