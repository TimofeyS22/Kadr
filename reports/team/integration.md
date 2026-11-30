# Интеграция — 30 ноября 2026

Рабочая ветка `codex/project-intake-20261124`, отдельный worktree `kadr-intake`. Исходный `kadr/main` и пользовательские изменения сохранены. Публикации не было.

## Проверенная база текущего цикла

Код после объединения watchdog экспорта, моделей речи и счётчика реестра (runtime соответствует `7338619`): TypeScript, lint, 122 test files / 815 passed / 2 skipped. Браузерная часть gate: 53 passed / 3 skipped, без ретраев. Перф-часть не выполнена: нагрузка Mac 70.72 при требовании <4; ожидание завершено ведущим после функциональных тестов, exit 143. Полный gate не считать зелёным. Логи: integration/check-lint.txt, integration/gate-20261130.txt.

Обновление dev-зависимостей `816983e`: собственная установка, 815 unit + typecheck/lint/build прошли. 95 файлов JS/CSS/HTML/manifest, включая service worker, побайтно совпадают с предыдущим продуктовым build. Audit 9→4, оставшаяся цепочка Workbox зарегистрирована SW-DEP-1. [Отчёт](dependencies.md).

## Суфлёр

34031fe добавляет проверку реального MediaRecorder с синтетическим микрофоном: 4/4 сценария, оба движка и обе камеры. Наличие сигнала проверено в исходных сохранённых байтах и экспорте; контрольный файл с дорожкой, но нулевым сигналом, отклонён. [Отчёт](teleprompter-audio.md).

Во время этой проверки найден отдельный P0 V-153: новый скачок фазы на 2 с в Chromium-экспорте отсутствует в raw. Он переоткрыт; исправление непрерывного PCM объединено в `a0b233b` после независимого ревью. Результат проверки наличия звука не доказывает отсутствие этого дефекта.

## Телефон

Пользователь подключил iPhone 15 / iOS 26.5.2. Safari WebDriver установил mock camera (`Mock video device 1`, тестовый bip-bop), поэтому такой источник отвергнут как доказательство настоящего захвата. Сессия закрыта; реальный дубль не сделан. `13a38c2` добавляет guard от ложного L5 PASS. Обычную Safari-проверку пользователь явно отложил. `/Kadr/next/` возвращает 404, live сообщает v1.9.15. Для последующей проверки установлен ios-webkit-debug-proxy 1.9.3; инспектор не запущен.

## Итоговый кандидат a0b233b

Объединены V-153 (`a0b233b`), камера/озвучка (`fb40934`, `c0fddf6`). V-153: финальные continuity/cancel/44.1k 8/8, raw 1/1, loudness 2/2; остаточная ошибка шва −0.028/+0.008 отсчёта. [Отчёт](export-audio-continuity.md). Камера: независимое ревью принято после исправления in-dialog alert, фоновых shortcuts и late-empty toast; final 10/10 двух движков. [Отчёт](a11y-rec.md).

На объединённом коде: typecheck/lint/build, 123 unit files / 818 passed / 2 skipped (`integration/final-checks-20261130.txt`); суфлёр 4/4 (`integration/final-teleprompter-20261130.txt`). Полный CI запущен: [46322351547](https://github.com/TimofeyS22/Kadr/actions/runs/46322351547), wrapper SHA ca1a8b8fbabe4fae350c76d3a1c6f393f59dca7f над a0b233b, без деплоя. Пока выполняется.

## Открытая работа

Speed стартовал при load 3.22: WebKit прошёл, Chromium styles CPU×4 превысил бюджет 16 ms (max 33.25 ms); финал 9 passed / 2 failed / 1 skipped. Второй fail: Chromium person tools 103.5 s против 54 s, load 17.7→29.9. Стартовая тихая нагрузка не сохранялась; требуется отдельное quiet A/B, красный результат не скрывается. Лог `integration/final-speed-20261130.txt`. Локальная совместимость точного live 3e08c48 и candidate a0b233b проверяется отдельно: обычный CI не собирает два дерева. SW-E2-2: a756718 улучшает подготовку и диагностику сценария, green 2/2 и negative 2/2; исторический WebKit waiting timeout не объяснён. L5 пользователь отложил. Публикации не было.

## Проверка staging

Точные опубликованный live `3e08c48` и кандидат `a0b233b`: stock stage 3 passed / 3 failed / 0 skipped. Оба движка с установленным live SW получили старую live-оболочку по `/next/`; direct HTTP при этом отдавал правильного кандидата. Повторно воспроизведён V-234. Контроль с уже обновлённым live 6/6 не доказывает реальную миграцию старого worker.

Отдельный loopback origin в том же браузерном профиле прошёл на двух движках: правильный SHA/маркер/noindex, 0 live-проектов, установка своего SW и собственный controller после reload. 255 precache GET сверены с файлами, ошибок нет. Независимое ревью export принято. Предварительные тайм-ауты probe вызваны ошибочным async polling, исправлено только измерение, прежние логи сохранены. Синтетический старый проект открылся, совпали ID, имя, ID ассетов и дорожки; побайтовая сохранность медиа этим snapshot не проверялась. SW-A-22 на stage с исправленным seed подсказок: WebKit 1 passed, Chromium 1 штатный skipped; это не L5 и не перенос всех live-проектов. Отчёт `stage-review.md`.

Для внешнего prerelease нужен отдельный HTTPS origin и проверка опубликованного SHA/контроллера/моделей. Никакого деплоя, unregister или очистки данных не было.

## Точечная проверка скорости в тихом окне

Без изменений runtime и порогов проверены исходные красные сценарии. Styles A/B точных 486f7fb/a0b233b: 2/2, max preview 1.98/2.10 ms при бюджете 16 ms, одинаковые Chromium 153 и Apple M3 Metal, load <4 до/после. Candidate person tools: 1/1, 42.1 s при бюджете 54 s, load 2.94→2.67, 900 кадров, маски 512px. Первый вызов person diagnostic содержал синтаксическую ошибку логирования и остановился до тестов; исправлен только harness, лог сохранён. Независимый export reviewer проверил SHA, diff assertions, raw attachments и готовый файл. [Отчёт](style-speed.md).

Прежний полный speed suite остаётся 9 passed / 2 failed / 1 skipped. Поздние результаты — отдельные целевые проверки, не повтор всего suite. Причина прежних выбросов не доказана; в тихом окне они не воспроизвелись.

## Исправления тестов после полного CI

В shard 4 исходного CI 46322351547: 219 passed / 2 failed / 12 skipped. Traces подтвердили две гонки теста. `93ba7ee` ждёт согласованной геометрии выросшей Speed-панели и выделенного ей места до baseline; прежние допуски сравнения сохранены. Штатно 2/2, delayed-observer old red/new green, injected real frame jump red оба движка. [Отчёт](short-sheet-frame.md). `31cd6b9` дожидается явного отказа от модели на чистом профиле с audible fixture перед реальным SRT picker; удалён прежний retry helper, обе проверки import сохранены. Штатно 6/6, delayed-cache old red/new green оба движка. [Отчёт](captions-import-ci.md).

Независимый export reviewer принял обе точные правки/controls. Runtime, lockfile, конфигурация сборки и браузеров относительно a0b233b не менялись. Targeted Oxlint и diff check интеграции прошли. Исходный CI пока выполняется, его красный результат не подменяется этими целевыми проверками.

## Завершённый первый CI и итоговый запуск

Полный run 46322351547 завершился за 86 минут: **1109 passed / 2 failed / 53 skipped**, 5/5 отчётов. WebKit 559/0/23, Chromium 550/2/30. Оба отказа описаны выше; других нет. Причины skips сохранены в `integration/ci-skips-20261130.txt`; камера/суфлёр 4/4 имеют expected status. [Сводка](integration/ci-full-summary-20261130.md). ZIP 15337283227 проверен по SHA256 `3a221a22ddc9c05972b1a93c9c14fd1544a79c5f63949f1b688e64bf654f5ad0`.

Целевой облачный run [46330891713](https://github.com/TimofeyS22/Kadr/actions/runs/46330891713) на 459ae77, wrapper db95403f6a0f11dd87b3496079cabac5a5e97620: **4 passed / 0 failed / 0 skipped**, оба движка, retries 0. [Сводка](integration/ci-targeted-summary-20261130.md). ZIP 15337368745 сверён SHA256 `77aa5d448ea11c0e0c8e6178ab1f43ef584224b2555790cb58142d61905f9003`.

Для единого полного результата запущен [46331396325](https://github.com/TimofeyS22/Kadr/actions/runs/46331396325), исходный commit 459ae77, wrapper aa45e4851da526164ab9500fc8605d1e99849736. Без дополнительных аргументов/ретраев, без публикации. Runtime соответствует a0b233b; изменены два теста. Итог пока ожидается.

## Дополнительная гонка model preflight

В полном run 46331396325 shard4: 220 passed / 1 failed / 12 skipped. Прежние два исправления прошли; новый отказ qa-chetko-screens:852 вызван моментальным `ask.isVisible()` перед удаляемой кнопкой Make. Трасса подтверждает настоящий consent вместо формы. Аудит нашёл ещё два доказанных случая того же класса в qa-verify-states (V-251/V-186): quiet-окно не гарантирует завершение preflight.

`e837e64` (источник afe306f): три сценария в двух e2e-файлах явно ждут запрос модели в свежем профиле с AAC. Контроль Cache.match: прежние 6/6 красные, исправленные 6/6 зелёные; штатные 6/6. Видимость Language после отказа и 60-секундный бюджет сохранены. Независимый export reviewer одобрил exact source. [Отчёт](model-consent-ci.md). Runtime/config/lockfile по-прежнему соответствуют a0b233b; targeted lint/diff check интеграции прошли.

Аналогичные helper в qa-verify-sheet-swipe/editor и optional consent при partial/warm retry qa-speech-download-stall прошли только статический аудит; их сбой не доказан и они не менялись. Три photo-only caller editor не должны принудительно ждать аудиомодель. Остальные shards полного run пока выполняются.

## Второй полный прогон и проверка общего кандидата

Run 46331396325 завершён за 90 минут, все 5 reports: **1109 passed / 2 failed / 53 skipped**. [Сводка](integration/ci-second-summary-20261130.md), artifact 15341662180 SHA256 `c3e53439f761bda49bba020e2c1edde890159af00126b34a242884c143e63eb5` проверен. Кроме model-consent race выше, privacy canary завис на `Promise.all(pending)` из-за raw headers раннего browser-owned /sw.js; ошибка line109 возникла уже при teardown, до planted HTTP. Причина отсутствия ответа/метаданных в CI не доказана, утечка продукта не обнаружена.

`4144267` (источник1015211), test-only: закрытие контекста завершает чтение метаданных, все реальные запросы продолжают сканироваться; неполные raw headers допустимы только для строго классифицированного bodyless bootstrap до появления canaries в свежем браузере, с явным отчётом. Late/unknown/malformed incomplete metadata — failure. Новые реальные Cookie/POST controls дополняют URL/base64/worker. Обычные 2/2, held initial Chromium positive, old drain red, поздний bootstrap red, malformed POST red оба, quiet Cookie+body leak red оба. Независимое ревью exact принято. [Отчёт](privacy-canary-ci.md). Runtime/public/config/lockfile по сравнению с a0b233b не менялись.

Полный [run 46340952155](https://github.com/TimofeyS22/Kadr/actions/runs/46340952155) на общем 4144267, wrapper 9c3d308234036b59a9191d343afcae686ae46ddc, запущен без дополнительных args/retries/deploy. Итог ожидается.

## Подтверждённая ошибка таймлайна и новый runtime

Run 46340952155 завершён за 86 минут: **1110 passed / 1 failed / 53 skipped**, все5reports. [Сводка](integration/ci-third-summary-20261130.md), artifact15346270350 SHA256 `8b524b9cab7ce017091fbde54ec1abc4aaeb7da6dab2a87fd29ce4454bb9278d` проверен. Privacy и прежние тестовые исправления прошли. Единственный отказ SW-U-17: при холодном Play DOM scroll336 после прыжка был возвращён к26px, игра оставалась на0.4s.

`e51e242` (источник7d8e319) исправляет `src/ui/Timeline.tsx`: отдельно запоминает последнюю обработанную реальную DOM-позицию, включая no-op settle и принятую ручную прокрутку. Ignore marker программных событий сохранён, pause/seek/hold/settle порядок и допуски прежние. Детерминированный first-play/resume контроль на старом runtime 4/4 red; новые4/4, старыеfive-jump+hold4/4, связанныеeditor10/10 green. Независимое exact review принято. [Отчёт](timeline-jump-ci.md). SW-U-17 сохранён P1/причина убрана, L5 не заявляется.

Объединённая проверка нового runtime: typecheck, 818unit/2skip, lint/build прошли. [Лог](integration/timeline-final-checks-20261130.txt). Полный [run46350416440](https://github.com/TimofeyS22/Kadr/actions/runs/46350416440) на3bf86a3, wrapper c53880c0db02e26f5b376a7bce3782caa8ee9c0d, запущен безargs/retries/deploy. Итог ожидается.

## Камера: входной сигнал и новые отказы CI4

`637e11b` (источник8ddec03): test-only fixture освобождает синтетические AudioContext/таймеры после остановки принадлежащих треков, возобновляет mic настоящим Record жестом и проверяет advancing clock до нативного MediaRecorder. Последний дубль после2× проверяется по PCM440Hz тем же checker, что и суфлёр. Финальные6/6, forcedresume2/2, rollbackcleanup2/2red, исходный silentChromium и mutedcopy отвергнуты; независимый reviewer одобрил. Typecheck/lint интеграции прошли. [Отчёт](camera-ci.md). Причина быстрого empty-save в CI не установлена. [Точечный облачный прогон](https://github.com/TimofeyS22/Kadr/actions/runs/46358528429) на637e11b выполняется.

В CI4 дополнительные отказы: Chromium backup seek45→0 (переход до первого измерения геометрии таймлайна, проверяется контроль); WebKit camera frame75 отсутствует в экспортированном62-frame файле, таймлайн уже имел2.1s после ожидания3.5s (раньше экспорта, raw не сохранён); WebKit caption slide1.3 экспорт полностью чёрный, после серий предупреждений WebGLcontextlimit; затем Shader:null. Причины исследуются, допуски и проверки не ослаблены. Фото/камера артефакт15349062003 SHA2563ad82f630787ee6c4eb337e1cfac8a835993712ca64260433c4b5a4d139e3aed проверен.

Targeted cloud637e11b run46358528429: **10/0/0**, оба движка, 3min, все1reports. [Сводка](integration/ci-camera-targeted-summary-20261130.md), artifact15349857133 digest653bfadc52e23b7df5778479eb27f22f93f92e86c86436efebe65e450ea287f1 проверен. Q27 final tone: WebKit RMS0.99984/share0.99998; Chromium0.99926/0.99995.

CI4 завершён **1109passed/6failed/53skipped**,86min,5/5reports; [сводка](integration/ci-fourth-summary-20261130.md), artifact15350137296 digest3cd94381e66877b95d1c17044b38e5c4fe0b868d8444e41fe528e9b815954409 проверен. Дополнительные финальные отказы tabs-delete WebKit/earlynotice и editor1252Chromium/newProject проверяются по trace. Backup test-only fix8f1aa1e (source1c5cfc1), controlsold/current×both4/4 доказали наследуемую pre-layout гонку. Exact time/frame/hash assertions сохранены; finalQ4обаgreen, независимое review. Первый localChromium после targetchecks упёрся в ENOSPC doublebackup; исходный лог сохранён, после удаления только disposableduplicates сценарий прошёл.
