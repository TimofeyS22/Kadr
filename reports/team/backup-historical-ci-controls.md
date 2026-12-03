# Исторические сбои резервного копирования и миниатюр

Оба контроля использовали один production preview с runtime-деревом `7b16adf`, по одному воркеру Playwright и без повторов.

## Сохранение архива при двойном клике

В исходном CI 44389966235 стек `download.saveAs: canceled` указывает на обработчик двойного клика в `qa-media-backup.spec.ts:119:134` (артефакт отчёта 14473443886). Исходный обработчик запускал `void d.saveAs` и считал наличие файла нужной длины признаком завершения. `a0380a0` ждёт завершения нативного скачивания и по-прежнему проверяет размер архива и `unzip -tq`. Дублирующие попытки проверяет отдельный тест single-flight.

Контроль на Chromium использовал настоящий `Download.saveAs` и добавлял 6 с к завершению его промиса после записи файла. Исходный тест дошёл до закрытия контекста с незавершённым `saveAs` и упал на этом условии. Исправленный дождался результата и прошёл. Штатный Q-4 с видео 1080p 60 с прошёл на обоих движках. Контроль воспроизвёл потерю владения промисом. Событие, вызвавшее исходную отмену скачивания, остаётся неизвестным.

### Удаление файла под действующим URL

Отдельный Chromium-контроль на Mac создаёт настоящий OPFS-файл, вызывает `getFile()` и создаёт URL для скачивания. При сохранении файла `download.saveAs` завершается успешно. При удалении записи OPFS между созданием URL и нажатием на ссылку Chromium всё ещё выдаёт событие `download`, но `download.saveAs` отклоняется с историческим текстом `download.saveAs: canceled`. Контекст браузера остаётся открытым в обоих случаях.

В `68ec2e9` второй вызов упаковки мог запуститься параллельно с первым и удалял прежний OPFS-архив при входе в `diskFile`. В отчёте того же рана WebKit зафиксированы два скачивания после двойного клика. Локальный контроль устанавливает механизм отмены для этого пути. Трасса исторического Chromium не сохранилась, поэтому порядок удаления записи и чтения файла в том ране неизвестен. Текущие проверки используют ожидание `saveAs`, один запуск упаковки и удержание первого OPFS-архива через последующие упаковки в той же и другой вкладках. [Сводка CI 44389966235](https://github.com/TimofeyS22/Kadr/actions/runs/44389966235/artifacts/14473443886)

```sh
(
  set -eu
  spec=e2e/qa-historical-backup-opfs-cancel-probe.spec.ts
  test ! -e "$spec"
  cp reports/team/backup-opfs-cancel-control.spec.txt "$spec"
  trap 'rm -f "$spec"' EXIT
  E2E_SLOTS=1 sh scripts/e2e-slot.sh node node_modules/@playwright/test/cli.js test "$spec" \
    --project=android-chromium --workers=1 --retries=0
)
```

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
