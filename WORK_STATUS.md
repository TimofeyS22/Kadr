# Kadr — текущая работа

Обновлено 30 ноября 2026. Интеграция: `codex/project-intake-20261124`, `/Users/timofejsemikin/Developer/kadr-intake`. Кодинг агентов: gpt-6.2-sol.

## Проверено и объединено

- Экспорт: ограничено ожидание OPFS write/close/getFile, работает отмена и повторный экспорт. Независимое ревью принято. [Отчёт](reports/team/review-export.md).
- Модели речи: чтение сохранённых частей после сбоя записи, завершение Range-загрузки и отмена ожидания записи исправлены. Независимое ревью принято. [Отчёт](reports/team/review-speech.md).
- Реестр: неверные строки больше не исчезают из счётчика; принятое ограничение отделено от блокеров. Независимое ревью принято. [Отчёт](reports/team/review-registry.md).
- V-153: непрерывное декодирование PCM при экспорте устраняет скачки на границах окон; независимое ревью принято. Итоговый код `a0b233b`. [Отчёт](reports/team/export-audio-continuity.md).
- Камера/озвучка: native dialog, возврат фокуса, объявления статуса, видимость ошибок и блокировка фоновых shortcuts; независимое ревью принято. [Отчёт](reports/team/a11y-rec.md).
- Зависимости: audit 9→4 moderate; оставшаяся dev-цепочка Workbox зарегистрирована SW-DEP-1. [Отчёт](reports/team/dependencies.md).
- После исправления таймлайна `e51e242`: TypeScript, lint, build; 123 unit-файла, 818 passed / 2 skipped. [Лог](reports/team/integration/timeline-final-checks-20261130.txt).
- SW-U-17: потеря pending scroll на первом кадре и при возобновлении исправлена; новые 4/4 и прежние 4/4, смежные 10/10, независимое ревью принято. L5 ещё нет. [Отчёт](reports/team/timeline-jump-ci.md).
- Суфлёр/камера: итоговые 6/6 WebKit/Chromium, включая переднюю/заднюю камеру, raw и экспорт. В 637e11b добавлены освобождение synthetic fixture, проверка часов микрофона до записи и тон последнего дубля после 2×; независимое ревью принято. Источник синтетический. [Лог](reports/team/integration/final-teleprompter-20261130.txt).

## Контрольная точка

| Исполнитель | Работа | Состояние |
|---|---|---|
| Ведущий | Полный CI приложения с исправленным таймлайном | [Run 46350416440](https://github.com/TimofeyS22/Kadr/actions/runs/46350416440) завершён: 1109 passed / 6 failed / 53 skipped. Q27 fixture и backup readiness исправлены; остальные отказы исследуются |
| Ведущий + registry | Бюджеты производительности | Первый suite 9/2/1 сохранён. Quiet styles A/B: 1.98/2.10 ms <16; candidate person tools 42.1 s <54. Независимая сверка принята; причина прежних выбросов не установлена |
| Агент speech_review | Совместимость live 3e08c48 и candidate a0b233b | Exact live/candidate: 3 pass / 3 fail; legacy SW подменяет /next/. Отдельный origin L2 прошёл на обоих движках, независимое ревью принято |
| Агент registry | CI: повторный импорт субтитров | Исправлено в 31cd6b9, 6/6 штатных + old/new delayed control, независимое ревью |
| Агент speech_review | CI: высота кадра в панели | Исправлено в 93ba7ee, 2/2 штатных + lag/jump controls, независимое ревью |
| Агент export | Независимое ревью CI-исправлений | Оба CI test-only исправления одобрены; V-153 отражён, L5 открыт |

[Точечные замеры скорости и исходные красные результаты](reports/team/style-speed.md). Новых правок продукта для этих замеров не было.

Предыдущий функциональный gate: 53 passed / 3 skipped на более раннем коде; это не полный e2e финального кандидата. Его speed-ожидание было остановлено из-за load 70.72. Текущий speed имеет отдельный лог и не подменяет старый результат.

## Ограничения готовности

Релиз ещё не объявлен готовым. Последний полный e2e завершился с шестью отказами; L5 на физических телефонах не выполнен. Пользователь подключил iPhone 15 (iOS 26.5.2), но отложил эту часть проверки. WebDriver подставляет mock camera; его сессия закрыта. Проверка настоящего микрофона и камеры не выполнена; `/next/` возвращает 404. Автоматический звук проверяется синтетическим входным сигналом, он не доказывает работу микрофона реального телефона. Инфраструктурные решения и проверки с живыми пользователями остаются отдельными воротами: [очередь](reports/team/registry/next-p0-p1.md).

V-234 повторно воспроизведён: текущий live service worker отдаёт старую страницу под адресом `/next/`. Для prerelease рекомендуется отдельный HTTPS origin, с проверкой SHA, своего контроллера и доставки моделей на размещённой версии. Локальный отдельный origin прошёл L2, но не доказывает HTTPS deployment/L5. Переход старого worker на новый в существующем профиле пока не проверен. [Отчёт](reports/team/stage-review.md).

Сайт не публиковался. Исходная папка `/Users/timofejsemikin/Developer/kadr` сохранена; разработка ведётся в отдельных worktrees. Это контрольная точка, обновляемая ведущим при переходе этапов.

Дополнительный цикл завершён: e837e64 исправляет три model-preflight теста в двух файлах. Old delayed 6/6 red, corrected controlled 6/6 green, обычные 6/6 green; независимое ревью принято. Остальные shards текущего CI ожидаются. Runtime остаётся a0b233b.

Privacy recorder исправлен в 4144267: чтение raw metadata завершается после закрытия контекста; строго ограниченный pre-input bootstrap отмечается явно, остальные неполные заголовки — failure. Нормальные проверки 2/2, положительные Cookie/body/worker и отрицательные late/malformed/leak контроли прошли; независимое ревью принято. Это не исправление доказанной утечки приложения. [Отчёт](reports/team/privacy-canary-ci.md).

Новый отказ run46340952155 shard5: SW-U-17 (qa-ui-rows:373). Трейс подтвердил реальную перезапись DOM scrollLeft 336→26 после прыжка к 5.6 s при холодном Play; до прыжка часы/scroll были 0, через515ms воспроизведение продолжалось на0.4s. speech_review воспроизводит точный механизм first-follow/ignoreScroll, export независимое ревью, registry отдельно подтвердил trace. Исправление принято в e51e242: отдельная acknowledged DOM position сохраняет pending intent; SW-U-17 остаётся P1 «причина убрана» до L5. Privacy в этом CI прошла, pre-input bootstrap metadata gap явно отмечен.

В run46350416440 shard2 Q-27 (WebKit) получил пустой четвёртый дубль камеры после Speed (ожидались 5 видео вместе с counter). Это final1500ms, initial500ms прошёл; inline empty alert появился <75ms после Stop. Причина CI пока не доказана. Отдельно подтверждены незакрытые synthetic AudioContext/таймеры fixture и WebKit empty при принудительно suspended synthetic mic. Export исправляет только fixture: valid advancing audio до recorder, cleanup по настоящему stop; Q27 дополнен проверкой реального тона в последнем экспортированном дубле. Runtime камеры не меняется, независимый reviewer speech_review.

CI4: fixture Q27 интегрирована 637e11b (источник 8ddec03), 6/6 и отрицательные контроли подтверждены. Новые отказы того же run: shard1 WebKit editor camera frame75 preview9/export0; shard5 Chromium backup seek45→0. Export исследует первый, speech_review второй, registry независимо проверяет второй. Shard4 green, shard3 ещё выполняется. Причины пока не установлены; новый полный CI до разбора не запускается.

Дополнительно shard1: WebKit photo export slide1.3 полностью чёрный, console сообщает превышение WebGL contexts и позднее Shader:null. Registry исследует GPU resources после независимого ревью backup. Точечный cloud camera run46358528429 запущен на637e11b, без retries. Typecheck/lint интеграции прошли.

Облачный targeted camera run46358528429 завершён: **10 passed / 0 failed / 0 skipped**, оба движка; проверен PCM последнего дубля. Summary artifact15349857133 sha256653bfadc52e23b7df5778479eb27f22f93f92e86c86436efebe65e450ea287f1 проверен. Это не физический микрофон и не закрытие неизвестной причины первоначального empty-save.

Полный CI4 итог1109/6/53, все5reports,86min. Последний shard добавил WebKit qa-tabs-delete уведомление раньше явной rename и Chromium editor1252 отсутствие preview при новом проекте. Проверяются трассы. Backup readiness интегрирован8f1aa1e, независимое ревью принято.

08:46 МСК: d7d98c6 добавляет диагностику native/stored bytes камеры и честный отказ на отсутствующем кадре (исходный frame75 отсутствовал; это не чёрный кадр). В3b29191 объединено независимое исправление GPU lifecycle и проверки после JPEG callback; 10unit/typecheck/lint зелёные. Cloud6cases photo+backup+camera:46360824906. Точный CI механизм чёрного JPEG не доказан; localfullcaption прерван после28JPEG при load151.

Отдельный доказанный дефект ранней остановки native camera: cloudold8706042 run46361014807 дал4/4 ожидаемых отказа. Candidate8602d18 независимо проверен, cloudgreen46361622811 проверяет earlystop/empty/queuedfinaldata и соседей. Old queued-final control4c1b2b3 run46361684535 выполняется. До green код камеры не интегрирован.

Tabs-delete: pending import save мог обнаружить удаление раньше rename; oldcontrol4a21bd2 cloud46361404163 проверяет это. Chromium новый проект: click во время entry animation, не GPU/voiceover; registry готовит ограниченный helper по существующему прецеденту qa-text-motion. Локальные тяжёлые браузерные проверки при load100–160 приостановлены, чужие процессы не затронуты. Освобождены только воспроизводимые неиспользуемые dist и дубли скачанных CI zip; нужные trace/context и SHA сохранены.

## Контрольная точка после прерывания

- Интеграция 660e7f8. GPU3b29191: штатные все-caption проверки обоих движков прошли; combinedrun46360824906 5passed/1failed из-за нового WebKit backup access-control pageerror. Ошибка не исключена фильтром, trace требует разбора.
- Frame format helper7daad7c: cloud46361959366 8/8, включая genuine old-click failure, new-click success, reduced motion и исходный sound test. Отчёт660e7f8.
- Tabs-delete14e25a3: cloudold46361404163 2 ожидаемых отказа; exactcandidate proof46362215225 6/6 (4 обычных+2 controlled). Сохраняется точный ID импортированного клипа до удаления, исходные запреты resurrection не изменены. Независимое статическое ревью registry и проверка ведущим приняты.
- Camera early-stop кандидат8602d18 пока НЕ интегрирован. Cloud46361622811:17passed/1failed — WebKit control предполагал ненулевой последний native chunk, но он был пустым; проверка ожидания финальных событий прошла. Old primary4red и queued2red подтверждены. Нужен детерминированный контроль удержания уже полученного ненулевого native chunk, затем тот же old/new прогон; source-review accepted, итоговая проверка не завершена. Черновик отчёта в kadr-camera-frame-ci/reports/team/camera-native-stop.md.
- Новый полный CI общего кандидата не запускался; последний полный1109/6/53 остаётся красным. Последний runtimecheck доGPU818unit/2skip; послеGPU targeted10unit/typecheck/lint прошли. Итоговый общий unit/gate ещё требуется.
- После прерывания живых агентов нет; фоновой автономной работы агентов не заявляем. Телефон не трогать: пользователь отложил L5. Публикации не было.

## Работа возобновлена

30 ноября: camera_resume (sol6.2) завершает детерминированный контроль native-stop на кандидате8602d18; backup_resume (sol6.2) исследует pageerror резервного копирования WebKit. После перезагрузки host нагрузка3.55, свободно18GiB. Общий npm run check текущей интеграции5ca5177 прошёл: TypeScript,824passed/2skipped,123unitfiles; лог reports/team/integration/resume-check-20261130.txt. iPhone отложен, публикация не выполняется.

## Итог возобновлённой разработки

- Runtime d1de2ad:5839a49 камераearlystop,3284d3a точный byte-control, d1de2ad остановкаthumbnailworker уходящего проекта. Независимое ревью ведущим принято.
- Камера: candidatecloud46373369913 18/18, old1269b403 cloud46373385816 2expectedred, одинаковые testbytes.
- Backup+worker lifecycle:13passed/1existingplatformskip, stalequeuedread oldred и lateoldreply/newworker/fallback обаgreen; exactCIerror локально не воспроизведён, воспроизведено нарушенное владение. Контроль сохранён3ed48a9.
- Общая интеграция: npm run check (824passed/2skipped), lint, build прошли. Лог resume-final-check-20261130.txt.
- Полный CI **46374270764** наd1de2ad wrapper36445d18f94c9b4db211c81c9a2bc20bf02b5e5f запущен, итог ещё не получен. https://github.com/TimofeyS22/Kadr/actions/runs/46374270764 . Следующий обязательный шаг — дождаться результата и разобрать любой отказ, не объявлять productionготовность до этого.
- iPhone/L5 по-прежнему отложен. main/сайт не публиковались.

## Полный прогон после camera/thumbnail fixes

Run46374270764 завершён:1122passed/1failed/53skipped, все5reports,79min. Artifact15361160016 SHA2568995907fcbea6e3e12ae47a6dbbfed4abe3c771aa900254b77a4daf0c9c57c83 проверен. Единственный отказ Chromium qa-media-scrub111 line138: frame/playhead разница4 при пороге<4. Agent scrub_fix(sol6.2) исследует trace и контролируемое воспроизведение; допуск не ослаблять. Все предыдущие исправленные сценарии в этом полном прогоне прошли.

## Последний отказ Q-9 разобран

33ea135 исправляет только измерение в тесте свайпа: время и изображение ждут совместной стабилизации, исходный допуск<4 сохранён. ExactCItrace: initialclock2.1s, laterDOMscroll135px=2.25s и imageframe67; runtime корректен. Обычные6/6 обаengine, controlledoldred delta4/newgreen delta2, blackimage и continuousmotion отказали как ожидается; независимый review принят. Typecheck/lint прошли. Отчёт reports/team/scrub-swipe-ci.md, воспроизводимый контроль сохранён.

Новый полный CI46389065344 на33ea135 (wrapper97f7a26f847ad7e358e14696db766d5d38a3ffc9) запущен: https://github.com/TimofeyS22/Kadr/actions/runs/46389065344 . Итог ещё ожидается. Последний завершённый полный1122/1/53 не подменяется локальными6/6. iPhone/L5 отложен, публикации нет.

## Полный CI зелёный; физический iPhone подключён

Run46389065344 на33ea135 успешно завершён:1123passed/0failed/53skipped, все5shards+summarygreen. Counts проверены в joblogs. Это не L5 и не разрешениепубликации.

Пользователь подключил телефон: devicectl подтверждает iPhone15 availablepaired, обычный WebKitinspector видит iOS26.5.2, покаabout:blank. ios_webkit_debug_proxy слушает9221/9222 (без SafariWebDriver/mockcamera). Пользователю отправлен шаг открытия обычного Safari/liveCamera. Опубликованный live ранееv1.9.15; проверку live нельзя приписывать новомуcandidate.

Актуальный счёт реестра344records/158unclosed:92причинаубрана,6проверенаL5,48open/reproduced,10needsdata,2limitations. Не трактовать158 как158действующихбагов; Z1states86, acceptedV223 отдельно.

## iPhone без пользовательской записи

Автоматический реальный iPhone15/iOS26.5.2 на опубликованнойv1.9.15:8/8шагов прошли (пример,play60FPS,splitundo,filters,1080pexport,reopen). Export H264/AAC1080x1920,223frames/7.444s,0blackframes,3.3x realtime. PCM mean-26.7dB/max-12.1dB подтверждает ненулевой звук готовогообразца. Реальный микрофон/камера/Photos/share НЕ проверялись: automation использует sample и чтениеготовогоBlob. Это не доказательство текущегоcandidateL5. Logs reports/team/integration/iphone-live-20261130. HTTP live200, /next/404. Нужен изолированный доверенныйHTTPSстенд точногокандидата; публикации/сертификаты не менялись.

Read-only release audit: к закрытойбете близко послеcandidateL5 и storage/update checks. Массовыйрелиз пока блокируют домен/доставкаизРФ, слабыеiOS/Androidстенды, телеметрия(кодготов,ключ/живойтрафикнет), novice trials и14days stability. FormalZ1=86состоянийреестра не означает86активныхcodebugs.

## Открытые проблемы: текущий цикл 2026-11-30

Запрос владельца: проверить ластик фона и устранить открытые/воспроизведённые проблемы; экономить токены, не требовать пользовательскую запись. Автоматическое «Вырезать фон» существует, ручной кисти-ластика в исходниках нет. SW-C-6 повторён на обоих движках: модель уверенно выделяет часть фрактала, эффект виден и в реальных фото/видео экспортах. Порог площади/связности не отделяет этот случай от положительных примеров; неподтверждённое изменение порогов не принято.

77e8e37: независимая сверка исторических парных контролей закрыла SW-CI-1 и SW-CI-2. Реестр: 344 записи, 156 незакрытых, 46 открытых/воспроизведённых. Остальные состояния нельзя считать действующими ошибками кода.

24927e2: исправлен токен контура тихой кнопки SW-U-13 (поднятая подложка 1,21 → 3,21; панель 1,33 → 3,54; поле 1,51 → 4,00). Статическое независимое ревью и просмотр снимка приняты; регрессия галереи 24/24 у автора. Общая ветка: npm run check — 825 passed / 2 skipped, npm run lint — успешно. Финальный CSS wiring test 2/2; evidence 2922def. SW-U-13 переведена в «причина убрана», физический Safari в очереди. Открытых/воспроизведённых теперь 45; незакрытых всего 156.

96d4652: исходный CI artifact уточнил SW-E3-4: отмена saveAs относится к двойному клику, а не к первому сохранению. Исполнитель registry_closures исправляет single-flight backup, также проверяет отмену/отказ saveFile (сейчас backupAll ошибочно помечает резервную копию сохранённой при false). После этого — SW-U-14 и SW-B-3. background_cutout сохраняет доказательство SW-C-6 и берёт SW-D-11; open_code_triage завершает SW-U-13 и измеряет SW-B-2. Авторы не закрывают собственные новые исправления.

Последний полный CI 46389065344: 1123/0/53 на 33ea135, до нового CSS-изменения. Публикации не было. Все внешние/device ворота сохраняются; устранение известных ошибок не равно готовности к массовому запуску.

## Итог текущего цикла 2026-11-30

Runtime3fd433a предотвращает параллельные backup и ложный успех после отмены/отказа; новая SW-A-23 причина убрана, L5 в очереди. Контраст24927e2 причина убрана. Тесты7980a92/8888457 устраняют ложные отказы таймера и отсоединённого холста; d100b61 закрепляет проверку консоли повреждённых субтитров. Production integration 11passed/3Safari-only skipped, build/check825passed2skipped/lint зелёные.

Независимо закрыты за цикл SW-CI-1, SW-CI-2, SW-U-14, SW-B-3, SW-D-11. Реестр345records/154unclosed/42open-or-reproduced. Детали: reports/team/integration/open-issues-20261130.md. SW-C-6 остаётся модельным false-positive; ручного ластика нет. SW-E3-7 локально не воспроизводится даже с откатом PCM fix, не приписывать ему устранение. SW-B-2 bounded Chromium замер не показал проблем бюджета; iPhone не проверен. SW-DEP-1 всё ещё4moderate.

Агенты текущего цикла завершили задания, публикации не было. При продолжении: известные незакрытые runtime/QA пункты, изолированный доверенныйHTTPS кандидат для L5, затем release gates. Последний полныйCI был до новых backup/CSS правок; не выдавать targeted11 за fullsuite.

## Автономный цикл продолжается, 2026-11-30

Пользователь прямо просит не останавливаться после этапов. Root интегрировал: 9d33953 компактный task-context(V244 причинаубрана);1752a15 awaitbackupdownload;1b9b1dd/4020d06 WebGLoracle (SWD12closed какduplicate с priorL5);90725da textdispose с2e663aa/7bb7a09 pendingframe+photoretry;6ae7718/1551ba2 exhaustiveLookmaps+compilecontrol (V205partial,open);36ec4e9 glyphfallback; c9f1663/6eb688b quickstopvoice retryproof. Q17/Q19 причинаубрана, SW-T1newN2causefixed/L5. Счёт346records/154unclosed/38open-or-reproduced. Check828passed2skipped, lintgreen послеmockfix. Компиляторныйконтроль rootповторилуспешно.

Активны lanes: background_cutout Q21–23 audio и migrationtests; open_code_triage Q20stickers/Q18offlinecustomfont; registry_closures first-filmstrip fallback/partialbitmapcleanup (f107bcc кандидат, browserproofожидается). Root production+dev интеграционный прогон queued/running, /tmp/kadr-autonomous-integration.log. F13 Stryker10.1.1 в отдельном kadr-mutation-pilot:120mutants narrow2testfiles10.83% — НЕ весьпроект; all-core runpending, /tmp/kadr-mutation-core-related.log. TS7 неэкспортирует parseConfigFileTextToJson, pilot исключаетtsconfig.json из sandbox (нетextends/references), отдельныйvitest config. Новыеtooldeps вintegration НЕ внесены.

Инцидентокружения: cp -cR унаследовалвложенные absolutelinks кshareddeps, npm ихповредил. Shared kadr-dependencies/node_modules восстановлен физической чистой npmci изintakelock, Playwright1.63/Oxlint1.92 проверены; старые временныеcopied-links удалены. Repo source/пользовательскийmain не менялись. Агентамсообщено. ПослеAPI403 агентывозобновлены. Публикации/новогоL5нет.
