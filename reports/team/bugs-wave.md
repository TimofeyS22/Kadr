# Декабрьская волна исправлений хранилища и обновления

Срез реестра `6702b24`: 368 строк, 168 незакрытых, 32 в статусах «открыта» или «воспроизведена». Среди этих 32 — 6 P0, 5 P1, 17 P2 и 4 P3. Z1 и Z2 остаются открыты. В этой волне не проводилась проверка Z3–Z7.

## V-234 — прекэш кандидата при активации live

`8fd1ecd` (интеграция `286e6bd`) убирает вызов очистки устаревших прекэшей Workbox. Он находил кэш соседнего scope `/Kadr/next/` по префиксу `/Kadr/` и удалял его при активации live worker. Обычная активация Workbox по-прежнему управляет записями в собственном прекэше.

Две пары сборок `/Kadr/` и `/Kadr/next/` сохранены в `test-results/precache-baseline` и `test-results/precache-fixed`. Для каждой пары запускается отдельный preview. В следующей команде `--outDir` указан для исходной сборки.

```sh
KADR_BASE=/Kadr/ node node_modules/vite/bin/vite.js preview --outDir test-results/precache-baseline --host 127.0.0.1 --port 47653 --strictPort
STAGE=1 E2E_URL=http://127.0.0.1:47653/Kadr/ E2E_SLOTS=1 sh scripts/e2e-slot.sh \
  npx playwright test e2e/qa-platform-stage.spec.ts -g 'activating the live worker' --workers=1 --retries=0
```

WebKit и Chromium на `6702b24`: 2 красных, в каждом 254 записи кандидата перед активацией и 0 после. С исправлением 2 зелёных, сохранился тот же набор из 254 URL. Ведущий независимо подтвердил красный и зелёный, выходы `test-results/precache-independent-red` и `test-results/precache-independent-green`. Это одна причина V-234. Исторический переход по HTTPS и проверка на физическом iPhone остаются открытыми.

## SW-D-22 — удаление проекта при предложенном скачивании копии

`5d1c3dd` переводит явную очистку ZIP при удалении проекта на тот же механизм удержания, который использует упаковка. Неактивные ZIP удаляются сразу. ZIP, который ещё пишется или передан механизму скачивания, удалится после освобождения Web Lock или локального удержания.

Тот же тест с базовым `/Kadr/` из `test-results/precache-baseline` (`6702b24`) и исправленной сборкой `/Kadr/` из `test-results/backup-fixed`. Preview запускается как для V-234 с нужным `--outDir`.

```sh
E2E_URL=http://127.0.0.1:47653/Kadr/ E2E_SLOTS=1 sh scripts/e2e-slot.sh \
  npx playwright test e2e/qa-media-backup.spec.ts -g 'deleting another project preserves' --workers=1 --retries=0
```

Красный на WebKit и Chromium, `test-results/precache-and-backup-control`: после удаления остаётся пустой список ZIP вместо одного удерживаемого файла. Зелёный на обоих движках, `test-results/backup-fixed-pw`: 6 проверок в трёх сценариях (`double tap packs|later backup leaves|deleting another project preserves`), включая целостность скачанного архива (`unzip -tq`, имя проекта в `project.json`) и очистку после завершения срока действия предложения. Независимый `backup-independent-green` с `ERR_CONNECTION_REFUSED` показывает недоступность локального сервера и не даёт доказательства о поведении. Физический iPhone и системное меню остаются в L5.

## Журнал восстановления двух разных проектов — класс N4, сосед V-120/V-107

В исходной сборке `5d1c3dd` оставался один общий ключ `kadr.journal`. Если IndexedDB не принимала сохранение в двух вкладках с разными проектами, вторая вкладка замещала копию первой. `e74485b` хранит по копии на ID проекта с прежней проверкой ревизии и чтением старого ключа. Успешное сохранение очищает совпавший журнал проекта. Сборка мусора сохраняет медиа, на которые ещё ссылаются журналы текущего окружения.

Сценарий вызывает `QuotaExceededError` только для записи проекта в IndexedDB. Обе вкладки показывают ошибку сохранения. Затем они закрываются, и оба проекта открываются заново через обычный интерфейс. Начальный контроль `test-results/journal-base-pw` выявил потерю первой правки на двух движках: ожидалось `First recovered`, получено `Project 1`. Контроль откатом повторил ту же ошибку на двух движках (`test-results/journal-control.log`, `test-results/journal-control-pw`). Для повтора контроля нужно поднять исходную сборку журнала `test-results/backup-fixed` на `127.0.0.1:4297`:

```sh
KADR_BASE=/Kadr/ node node_modules/vite/bin/vite.js preview --outDir test-results/backup-fixed --host 127.0.0.1 --port 4297 --strictPort
E2E_URL=http://127.0.0.1:4297/Kadr/ E2E_SLOTS=1 sh scripts/e2e-slot.sh \
  npx playwright test e2e/qa-verify-journal.spec.ts -g 'failed saves in two different projects' --workers=1 --retries=0
```

Проверка с новой сборкой включает восстановление обеих правок, старый формат журнала, отбрасывание устаревшей ревизии и два сценария удаления проекта из соседней вкладки:

```sh
E2E_SLOTS=1 sh scripts/e2e-slot.sh npx playwright test \
  e2e/qa-verify-journal.spec.ts e2e/qa-tabs-delete.spec.ts --workers=1 --retries=0
```

Проверка изолирует конфликт между разными ID. Фактическое исчерпание квоты устройства и одновременные конфликтующие правки одного проекта находятся за пределами этого сценария.

На итоговом `e74485b` прошли 10 из 10 проверок WebKit и Chromium, `npm run check` (134 файла, 926 тестов прошло, 3 пропущено) и `npm run lint`. Сборка и вывод сохранены в `test-results/journal-final.log`, результаты Playwright — в `test-results/journal-final-pw`.

`ef5d9c1` обновляет два скрипта L5. Проверки удаления и сплита читают журнал проверяемого проекта, включая старый ключ при совпадении ID. Подготовка проекта для проверки инструментов очищает только его журнал. `node --check` прошёл для обоих скриптов. Проверка фрагментов JavaScript подтвердила выбор нового и старого ключей, сохранение чужого журнала и обращение к пространству кандидата через методы страницы. Физический прогон этих скриптов не выполнялся.
