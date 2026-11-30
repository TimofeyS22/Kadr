# Исторические сбои резервного копирования и миниатюр

Оба контроля использовали один production preview с runtime-деревом `7b16adf`, по одному воркеру Playwright и без повторов.

## Сохранение архива при двойном клике

В исходном CI 44389966235 стек `download.saveAs: canceled` указывает на обработчик двойного клика в `qa-media-backup.spec.ts:119:134` (артефакт отчёта 14473443886). Исходный обработчик запускал `void d.saveAs` и считал наличие файла нужной длины признаком завершения. `a0380a0` ждёт завершения нативного скачивания и по-прежнему проверяет размер архива и `unzip -tq`. Дублирующие попытки проверяет отдельный тест single-flight.

Контроль на Chromium использовал настоящий `Download.saveAs` и добавлял 6 с к завершению его промиса после записи файла. Исходный тест дошёл до закрытия контекста с незавершённым `saveAs` и упал на этом условии. Исправленный дождался результата и прошёл. Штатный Q-4 с видео 1080p 60 с прошёл на обоих движках. Контроль воспроизвёл потерю владения промисом. Событие, вызвавшее исходную отмену скачивания, остаётся неизвестным.

```sh
export E2E_URL=http://127.0.0.1:4191/
E2E_SLOTS=1 sh scripts/e2e-slot.sh python3 reports/team/backup-save-teardown-control.py
```

## Загрузка скрипта миниатюр в WebKit

Удержание реального запроса `thumbs.worker-CiN32z8b.js` во время `page.goto('./')` дважды завершилось с пустым списком `pageerror`. При отдельно заданном отказе `route.abort('accessdenied')` в открытом редакторе тот же скрипт дал настоящий WebKit `pageerror` с окончанием `due to access control checks.` и сетевым статусом `Blocked by Web Inspector`. Имя скрипта и текст совпадают с V-107 в отчёте 44389966235. Отказ Web Inspector проверяет этот путь ошибки. Источник отказа при исходной навигации остаётся неизвестным. Контроль чтения Blob при закрытии проекта отдельно описан в [backup-worker-ci.md](backup-worker-ci.md).

```sh
(
  set -eu
  spec=e2e/qa-historical-worker-navigation-probe.spec.ts
  test ! -e "$spec"
  cp reports/team/backup-worker-denial-control.spec.txt "$spec"
  trap 'rm -f "$spec"' EXIT
  E2E_SLOTS=1 sh scripts/e2e-slot.sh node node_modules/@playwright/test/cli.js test "$spec" \
    --project=iphone-webkit --workers=1 --retries=0
)
```
