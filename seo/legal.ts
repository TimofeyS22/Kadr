// "Privacy" and "Licenses" (docs/12 stage 6, G6): static pages next to the task pages, in Russian and English.
// Every statement here must be true of Kadr today: what runs on the device, what is downloaded and from where, what
// is kept. The licenses cover what ships in the browser bundle and what the app downloads, with the attributions
// their licenses ask for. When a dependency, model, font or sample changes, change this file (CLAUDE.md §4).
import music from '../public/music/music.json' with { type: 'json' };
import type { Lang } from './tasks.ts';

export type LegalId = 'privacy' | 'licenses';
export const LEGAL: LegalId[] = ['privacy', 'licenses'];
export const legalPath = (id: LegalId, lang: Lang) => `${lang}/${id}/`;

const ISSUES = 'https://github.com/TimofeyS22/Kadr/issues';
const REPO = 'https://github.com/TimofeyS22/Kadr';

type Section = { h: string; p?: string[]; items?: string[] };
export interface LegalPage { title: string; description: string; h1: string; intro: string; sections: Section[] }

/** Text with [label](url) links; everything else is escaped by the renderer. */
export const PRIVACY: Record<Lang, LegalPage> = {
  ru: {
    title: 'Конфиденциальность — «Чётко»',
    description: 'Как «Чётко» обрабатывает данные на устройстве и что отправляется на сервер при распознавании русской речи по вашему выбору.',
    h1: 'Конфиденциальность',
    intro: '«Чётко» обрабатывает медиа на вашем устройстве по умолчанию. При создании субтитров или рилса на русском вы можете отдельно выбрать обработку звука на нашем сервере.',
    sections: [
      { h: 'Что обрабатывается на устройстве', items: [
        'Видео, фото и звук остаются на устройстве при импорте, монтаже, наложении эффектов и экспорте.',
        'Распознавание речи по умолчанию работает в браузере. Удаление пауз и сам монтаж рилса выполняются на устройстве.',
        'Удаление фона, скрытие лиц, авторефрейм, шумоподавление — тоже на устройстве.',
      ] },
      { h: 'Распознавание русской речи на сервере', items: [
        'Если выбрать «На сервере» и нажать «Отправить звук и создать субтитры» или «Отправить звук и сделать рилс», «Чётко» отправит подготовленную дорожку в пределах выбранного диапазона. Для рилса и субтитров по своему тексту распознаётся весь проект, а ваш текст сопоставляется со словами на устройстве. Исходные файлы видео, фото и проекта остаются на устройстве.',
        'На сервер передаётся голос до применения голосовых эффектов. «Чётко» исключает из этой дорожки звуки, которые может распознать как добавленные встроенным инструментом «Звуковые эффекты».',
        'Мы удаляем звук после обработки. Результат распознавания хранится на сервере до 15 минут. Готовый монтаж и субтитры сохраняются в проекте на устройстве.',
      ] },
      { h: 'Что скачивается и откуда', items: [
        'Сам Само «Чётко» — с этого сайта (GitHub Pages). После первого визита оно работает и без интернета.',
        'Модели распознавания речи (41–249 МБ) — один раз, при первом использовании субтитров, с этого же сайта; если он недоступен, и для самой большой модели («Максимально точно», Whisper small) — с [Hugging Face](https://huggingface.co). Запрос содержит только адрес файла модели; ваши данные в нём не передаются. Сайт, с которого идёт файл, видит ваш IP-адрес, как любой сайт.',
        'Музыка из библиотеки — с этого сайта, когда вы её выбираете.',
      ] },
      { h: 'Что хранится и где', items: [
        'Проекты, медиа, модели и журнал ошибок хранятся в браузере на этом устройстве (IndexedDB, Cache API, файловая система сайта). Удалить их можно, удалив проекты в «Чётко» или данные сайта в настройках браузера.',
        'Safari на iPhone стирает данные сайта, который не открывали 7 дней, если он не добавлен на экран «Домой». Для важных проектов сохраняйте бэкап.',
      ] },
      { h: 'Чего нет', items: [
        'Нет регистрации, аккаунтов, рекламы, cookie и сторонних трекеров.',
        'Нет телеметрии, уходящей с устройства: счётчики действий хранятся только в памяти открытой вкладки. Если когда-нибудь появится обезличенная статистика, она будет без содержимого, с возможностью отказа, и эта страница изменится до неё.',
      ] },
      { h: 'Ошибки', p: [
        'Когда что-то не получается, «Чётко» показывает «Подробнее»: версию, устройство, где и какая ошибка. Это же хранится на устройстве (последние 50 записей) и видно на странице диагностики. Ничего не отправляется само: кнопка «Скопировать для поддержки» кладёт текст в буфер обмена, а отправите ли вы его — решаете вы. Имён файлов и вашего текста в нём нет.',
      ] },
      { h: 'Связь', p: [`Вопросы и сообщения об ошибках — в [GitHub Issues](${ISSUES}). Исходный код «Чётко» открыт: [${REPO.replace('https://', '')}](${REPO}).`] },
    ],
  },
  en: {
    title: 'Privacy — Chetko',
    description: 'How Chetko processes data on your device and what it sends to the server if you choose server recognition for Russian speech.',
    h1: 'Privacy',
    intro: 'Chetko processes your media on your device by default. When making captions or a reel in Russian, you can choose to process audio on our server.',
    sections: [
      { h: 'What is processed on the device', items: [
        'Video, photos and audio stay on your device during import, editing, effects and export.',
        'Speech recognition runs in your browser by default. Removing pauses and editing the reel run on your device.',
        'Background removal, face hiding, auto reframe and noise reduction run on the device too.',
      ] },
      { h: 'Russian speech recognition on the server', items: [
        'When you choose “On the server” and press “Upload audio and create captions” or “Upload audio and make the reel”, Chetko sends prepared audio for the selected range. Reels and captions from your own text use audio from the whole project. Your text is matched to speech on your device. Original video, photo and project files stay on your device.',
        'The server receives the voice as it sounds before voice effects. Chetko excludes sounds it can identify as coming from the built-in Sound effects tool.',
        'We delete audio after processing. The recognition result is kept on the server for up to 15 minutes. The edited reel and captions are saved in the project on your device.',
      ] },
      { h: 'What is downloaded, and from where', items: [
        'Chetko itself, from this site (GitHub Pages). After the first visit it works offline.',
        'Speech recognition models (41–249 MB), once, the first time you make captions, from this same site; if it cannot be reached, and for the largest one (“Most accurate”, Whisper small), from [Hugging Face](https://huggingface.co). The request holds only the model file’s address, none of your data. The site a file comes from sees your IP address, as any website does.',
        'Library music, from this site, when you pick it.',
      ] },
      { h: 'What is stored, and where', items: [
        'Projects, media, models and the error log are stored in the browser on this device (IndexedDB, Cache API, the site’s file system). Delete them by deleting projects in Chetko or the site’s data in the browser settings.',
        'Safari on iPhone erases the data of a site not opened for 7 days unless it is on the Home Screen. Keep a backup of important projects.',
      ] },
      { h: 'What there is not', items: [
        'No sign-up, accounts, ads, cookies or third-party trackers.',
        'No telemetry leaves the device: action counters live only in the memory of the open tab. If anonymous statistics ever come, they will carry no content, have an opt-out, and this page will change before they do.',
      ] },
      { h: 'Errors', p: [
        'When something fails, Chetko offers “Details”: the version, the device, where and what kind of error. The same is kept on the device (the last 50 entries) and shown on the diagnostics page. Nothing is sent by itself: “Copy for support” puts the text on the clipboard, and whether you send it is up to you. File names and your text are not in it.',
      ] },
      { h: 'Contact', p: [`Questions and bug reports: [GitHub Issues](${ISSUES}). Chetko’s source code is open: [${REPO.replace('https://', '')}](${REPO}).`] },
    ],
  },
};

const lic = (name: string, by: string, license: string, url: string, note = '') => `[${name}](${url}) — ${by}, ${license}${note ? `. ${note}` : ''}`;

const MODELS: Record<Lang, string[]> = {
  ru: [
    lic('GigaAM v3', 'Sber (ai-sage), экспорт в ONNX — istupakov', 'MIT', 'https://huggingface.co/istupakov/gigaam-v3-onnx', 'Русская речь'),
    lic('FastConformer Hybrid Large RU P&C', 'NVIDIA, экспорт в ONNX int8 — istupakov', '[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)', 'https://huggingface.co/nvidia/stt_ru_fastconformer_hybrid_large_pc', 'Русская речь на телефонах. Изменения: преобразована в ONNX и квантована в int8 ([istupakov/stt_ru_fastconformer_hybrid_large_pc_onnx](https://huggingface.co/istupakov/stt_ru_fastconformer_hybrid_large_pc_onnx)); «Чётко» берёт выход CTC'),
    lic('Whisper tiny, base, small', 'OpenAI, преобразование в ONNX — onnx-community (Hugging Face)', 'Apache-2.0', 'https://huggingface.co/openai/whisper-base', 'Речь на других языках'),
    lic('Silero VAD', 'Silero Team, ONNX — onnx-community', 'MIT', 'https://huggingface.co/onnx-community/silero-vad', 'Поиск речи'),
    lic('Selfie Segmenter', 'Google (MediaPipe)', 'Apache-2.0', 'https://ai.google.dev/edge/mediapipe/solutions/vision/image_segmenter', 'Удаление фона'),
    lic('MediaPipe DeepLab-v3', 'Google (MediaPipe)', 'Apache-2.0', 'https://huggingface.co/litert-community/MediaPipe-ImageSegmenter-DeepLab-V3', 'Проверка наличия человека перед удалением фона'),
    lic('BlazeFace (short range)', 'Google (MediaPipe)', 'Apache-2.0', 'https://ai.google.dev/edge/mediapipe/solutions/vision/face_detector', 'Скрытие лиц'),
    lic('RNNoise', 'Xiph.Org Foundation, Jean-Marc Valin', 'BSD-3-Clause', 'https://github.com/xiph/rnnoise', 'Шумоподавление (сборка WASM — @shiguredo/rnnoise-wasm, Apache-2.0)'),
  ],
  en: [
    lic('GigaAM v3', 'Sber (ai-sage), ONNX export by istupakov', 'MIT', 'https://huggingface.co/istupakov/gigaam-v3-onnx', 'Russian speech'),
    lic('FastConformer Hybrid Large RU P&C', 'NVIDIA, ONNX int8 export by istupakov', '[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)', 'https://huggingface.co/nvidia/stt_ru_fastconformer_hybrid_large_pc', 'Russian speech on phones. Changes: converted to ONNX and quantized to int8 ([istupakov/stt_ru_fastconformer_hybrid_large_pc_onnx](https://huggingface.co/istupakov/stt_ru_fastconformer_hybrid_large_pc_onnx)); Chetko uses its CTC output'),
    lic('Whisper tiny, base, small', 'OpenAI, ONNX conversion by onnx-community (Hugging Face)', 'Apache-2.0', 'https://huggingface.co/openai/whisper-base', 'Speech in other languages'),
    lic('Silero VAD', 'Silero Team, ONNX by onnx-community', 'MIT', 'https://huggingface.co/onnx-community/silero-vad', 'Finding speech'),
    lic('Selfie Segmenter', 'Google (MediaPipe)', 'Apache-2.0', 'https://ai.google.dev/edge/mediapipe/solutions/vision/image_segmenter', 'Background removal'),
    lic('MediaPipe DeepLab-v3', 'Google (MediaPipe)', 'Apache-2.0', 'https://huggingface.co/litert-community/MediaPipe-ImageSegmenter-DeepLab-V3', 'Person detection before background removal'),
    lic('BlazeFace (short range)', 'Google (MediaPipe)', 'Apache-2.0', 'https://ai.google.dev/edge/mediapipe/solutions/vision/face_detector', 'Hiding faces'),
    lic('RNNoise', 'Xiph.Org Foundation, Jean-Marc Valin', 'BSD-3-Clause', 'https://github.com/xiph/rnnoise', 'Noise reduction (WASM build: @shiguredo/rnnoise-wasm, Apache-2.0)'),
  ],
};

/** Libraries in the browser bundle (`npm ls --omit=dev`, without packages only Node uses). */
const LIBRARIES: [string, string, string][] = [
  ['React, React DOM', 'MIT', 'https://github.com/facebook/react'],
  ['Mediabunny', 'MPL-2.0', 'https://github.com/Vanilagy/mediabunny'],
  ['SoundTouchJS (@soundtouchjs/core, interpolation-strategy-lanczos)', 'MPL-2.0', 'https://github.com/cutterbl/SoundTouchJS'],
  ['Transformers.js (@huggingface/transformers, tokenizers)', 'Apache-2.0', 'https://github.com/huggingface/transformers.js'],
  ['@huggingface/jinja', 'MIT', 'https://github.com/huggingface/huggingface.js'],
  ['ONNX Runtime Web', 'MIT', 'https://github.com/microsoft/onnxruntime'],
  ['FlatBuffers', 'Apache-2.0', 'https://github.com/google/flatbuffers'],
  ['Long.js', 'Apache-2.0', 'https://github.com/dcodeIO/long.js'],
  ['protobuf.js', 'BSD-3-Clause', 'https://github.com/protobufjs/protobuf.js'],
  ['guid-typescript', 'ISC', 'https://github.com/NicolasDeveloper/guid-typescript'],
  ['platform.js', 'MIT', 'https://github.com/bestiejs/platform.js'],
  ['MediaPipe Tasks Vision', 'Apache-2.0', 'https://github.com/google-ai-edge/mediapipe'],
  ['@shiguredo/rnnoise-wasm', 'Apache-2.0', 'https://github.com/shiguredo/rnnoise-wasm'],
  ['Lucide icons (lucide-react)', 'ISC', 'https://github.com/lucide-icons/lucide'],
  ['Zustand', 'MIT', 'https://github.com/pmndrs/zustand'],
  ['Immer', 'MIT', 'https://github.com/immerjs/immer'],
  ['fflate', 'MIT', 'https://github.com/101arrowz/fflate'],
  ['gifenc', 'MIT', 'https://github.com/mattdesl/gifenc'],
  ['idb-keyval', 'Apache-2.0', 'https://github.com/jakearchibald/idb-keyval'],
  ['tslib', '0BSD', 'https://github.com/microsoft/tslib'],
  ['Workbox (service worker)', 'MIT', 'https://github.com/GoogleChrome/workbox'],
];

// Read from the catalog itself, so the page cannot name the wrong people (audit V-195).
const counts = new Map<string, number>();
for (const track of (music as { tracks: { artist: string }[] }).tracks) counts.set(track.artist, (counts.get(track.artist) ?? 0) + 1);
const byCount = [...counts].sort((a, b) => b[1] - a[1]);
const ARTISTS = {
  ru: byCount.map(([a, n]) => `${a} (${n})`).join(', '),
  en: byCount.map(([a, n]) => `${a} (${n})`).join(', '),
};

const FONTS = [
  'Amatic SC', 'Anton', 'Bad Script', 'Bebas Neue', 'Caveat', 'Comfortaa', 'Cormorant Garamond', 'Days One', 'Dela Gothic One', 'Exo 2',
  'Fira Sans', 'Forum', 'Geologica', 'Golos Text', 'Great Vibes', 'IBM Plex Mono', 'Inter', 'Jost', 'Lobster', 'Lora', 'Manrope', 'Marck Script',
  'Montserrat', 'Neucha', 'Noto Serif Display', 'Nunito', 'Onest', 'Oranienbaum', 'Oswald', 'Pacifico', 'Pangolin', 'Play', 'Playfair Display',
  'Poiret One', 'Press Start 2P', 'PT Serif', 'Raleway', 'Roboto Mono', 'Rubik', 'Rubik Bubbles', 'Rubik Glitch', 'Rubik Mono One',
  'Rubik Spray Paint', 'Ruslan Display', 'Russo One', 'Tektur', 'Tenor Sans', 'Unbounded', 'Yeseva One', 'Ysabeau'
];

const SOVA: Record<Lang, string> = {
  ru: 'Образец живой речи на странице диагностики (10 с) — из набора [SOVA RuDevices](https://huggingface.co/datasets/bond005/sova_rudevices) (SOVA.ai; публикация на Hugging Face — Иван Бондаренко, bond005), лицензия [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Изменения: фрагменты вырезаны, склеены с паузами и пережаты в AAC.',
  en: 'The live speech sample on the diagnostics page (10 s) is from [SOVA RuDevices](https://huggingface.co/datasets/bond005/sova_rudevices) (SOVA.ai; published on Hugging Face by Ivan Bondarenko, bond005), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Changes: excerpts were cut, joined with pauses and re-encoded to AAC.',
};

/** Privacy copy for a build that offers the first-party reliability counter. */
export function privacyWithEvents(lang: Lang): LegalPage {
  const line = lang === 'ru'
    ? 'Обезличенная статистика надёжности выключена по умолчанию. После включения «Чётко» отправляет на свой сервер только день начала попытки (UTC), тип устройства (компьютер, iPhone, iPad или Android), вид операции (экспорт, субтитры, рилс или импорт) и её состояние: началась, завершилась, не удалась, отменена или прервана. В отчётах нет видео, имён файлов и проектов, текста, сообщений об ошибках и идентификаторов. Сервер не сохраняет IP-адреса для этих отчётов и хранит только суммарные счётчики за 45 дней. Отключение останавливает новые отчёты из этого браузера и удаляет незавершённые локальные записи. Уже учтённые отчёты остаются в общих счётчиках до их истечения.'
    : 'Anonymous reliability statistics are off by default. If you opt in, Chetko sends only the day an attempt began (UTC), device category (desktop, iPhone, iPad or Android), operation (export, captions, reel or import) and status (started, succeeded, failed, cancelled or interrupted) to its own server. Reports contain no media, file or project names, text, error messages or identifiers. The server does not retain IP addresses for these reports and stores only aggregate counts for 45 days. Turning statistics off stops new reports from this browser and clears unfinished local records. Reports already counted stay in the aggregates until they expire.';
  const was = lang === 'ru' ? 'Нет телеметрии' : 'No telemetry';
  const page = PRIVACY[lang];
  return { ...page, sections: page.sections.map((s) => (s.items ? { ...s, items: s.items.map((i) => (i.startsWith(was) ? line : i)) } : s)) };
}

export const LICENSES: Record<Lang, LegalPage> = {
  ru: {
    title: 'Лицензии — «Чётко»',
    description: 'Модели, библиотеки, шрифты, музыка и записи, на которых построен «Чётко», и их лицензии.',
    h1: 'Лицензии',
    intro: 'Приложение «Чётко» построено на открытых моделях и библиотеках. Спасибо их авторам. Ниже — всё, что приходит в браузер, и лицензии.',
    sections: [
      { h: 'Модели (скачиваются при первом использовании)', items: MODELS.ru },
      { h: 'Библиотеки', items: LIBRARIES.map(([n, l, u]) => `[${n}](${u}) — ${l}`) },
      { h: 'Исходный код под MPL-2.0', p: [
        'Mediabunny и SoundTouchJS распространяются по [Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/); их исходный код — по ссылкам выше. «Чётко» при сборке меняет три места библиотеки Mediabunny: в src/target.js буфер в памяти растёт обычными ArrayBuffer вместо резервирования 4 ГиБ адресного пространства, в src/media-source.js проверка задержки кодировщика ограничена по времени и не может остановить экспорт, а в src/media-sink.js закрытый видеодекодер отпускает холст, через который на Android копирует кадры. Изменения — [scripts/no-reserve.ts](https://github.com/TimofeyS22/Kadr/blob/main/scripts/no-reserve.ts) в открытом репозитории «Чётко».',
      ] },
      { h: 'Шрифты', p: [`${FONTS.join(', ')} — [SIL Open Font License 1.1](https://openfontlicense.org), пакеты [Fontsource](https://fontsource.org).`] },
      { h: 'Музыка', p: [`Авторы треков библиотеки: ${ARTISTS.ru}. Все треки — [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (общественное достояние), источник — [Free Music Archive](https://freemusicarchive.org/). Название, автор и ссылка на источник каждого трека есть в «Чётко», в кнопке «Скопировать лицензию».`] },
      { h: 'Тексты лицензий', p: ['Полные тексты и уведомления об авторских правах всех библиотек и шрифтов: [third-party-licenses.txt](../../third-party-licenses.txt).'] },
      { h: 'Записи', p: [SOVA.ru] },
    ],
  },
  en: {
    title: 'Licenses — Chetko',
    description: 'The models, libraries, fonts, music and recordings Chetko is built on, and their licenses.',
    h1: 'Licenses',
    intro: 'Chetko is built on open models and libraries. Thanks to their authors. Below is everything that reaches your browser, with its license.',
    sections: [
      { h: 'Models (downloaded on first use)', items: MODELS.en },
      { h: 'Libraries', items: LIBRARIES.map(([n, l, u]) => `[${n}](${u}) — ${l}`) },
      { h: 'Source code under MPL-2.0', p: [
        'Mediabunny and SoundTouchJS are distributed under the [Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/); their source code is at the links above. When Chetko is built, it changes three places in Mediabunny: in src/target.js an in-memory buffer grows with plain ArrayBuffers instead of reserving 4 GiB of address space, in src/media-source.js the encoder delay probe is bounded in time and cannot stop an export, and in src/media-sink.js a closed video decoder lets go of the canvas it copies frames through on Android. The changes are [scripts/no-reserve.ts](https://github.com/TimofeyS22/Kadr/blob/main/scripts/no-reserve.ts) in Chetko’s open repository.',
      ] },
      { h: 'Fonts', p: [`${FONTS.join(', ')}: [SIL Open Font License 1.1](https://openfontlicense.org), [Fontsource](https://fontsource.org) packages.`] },
      { h: 'Music', p: [`Library tracks are by ${ARTISTS.en}. All of them are [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (public domain), from the [Free Music Archive](https://freemusicarchive.org/). The title, artist and source link of each track are in Chetko, under “Copy license”.`] },
      { h: 'License texts', p: ['The full texts and copyright notices of every library and font: [third-party-licenses.txt](../../third-party-licenses.txt).'] },
      { h: 'Recordings', p: [SOVA.en] },
    ],
  },
};
