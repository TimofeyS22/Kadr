# Чтение миниатюр после выхода из редактора

В [WebKit CI](https://github.com/TimofeyS22/Kadr/actions/runs/46360824906/job/141655653117) переход на главную начался на отметке трассы 290636.750 мс. Через 39.682 мс WebKit сообщил об отказе чтения Blob. Стек ведёт из обработчика запроса воркера миниатюр в `leasedReader.read` и `Blob.slice().arrayBuffer()`. UUID Blob отличается от четырёх UUID скачанных архивов. SHA-256 вложенной трассы одинаков в артефактах `failures-1` и `blob-1`: `91ceecb439d0c04215129cd63bef768a1a4d334c879ac7e8f5f53c1f59039fde`.

На исходной сборке контроль очереди зафиксировал один новый Blob-read после выхода, на исправленной — ноль. Сохранённый здесь дополнительный контроль удерживает завершение уже начатого нативного чтения до запуска нового воркера. После возврата позднего результата закрытый воркер получил ноль ответов, ширина освобождённой миниатюры стала нулём, а повторно открытый проект достроил свою полосу миниатюр. Второй контроль проверил полосу при недоступном воркере. Оба контроля прошли в WebKit и Chromium. Вместе с полным набором бэкапа — 13 успешных проверок и один штатный Chromium-пропуск Safari-сценария. Точное сообщение об отказе чтения зафиксировано в CI, локально воспроизведено продолжение работы воркера. Физический iPhone не проверялся.

Из корня репозитория с установленными зависимостями, браузерами Playwright и фикстурами (`npm run fixtures`):

```sh
(
  set -eu
  probe=e2e/qa-media-backup-probe.spec.ts
  test ! -e "$probe"
  cp reports/team/backup-worker-control.spec.txt "$probe"
  trap 'rm -f "$probe"' EXIT
  E2E_SLOTS=1 sh scripts/e2e-slot.sh sh -c '
    npm run build
    node node_modules/vite/bin/vite.js preview --outDir "$PWD/dist" --host 127.0.0.1 --port 4286 --strictPort &
    server=$!
    trap "kill $server 2>/dev/null || true" EXIT
    for attempt in $(seq 1 50); do
      if curl -fsS http://127.0.0.1:4286/ >/dev/null 2>&1; then break; fi
      sleep .2
    done
    kill -0 "$server"
    E2E_URL=http://127.0.0.1:4286/ node node_modules/@playwright/test/cli.js test \
      e2e/qa-media-backup.spec.ts e2e/qa-media-backup-probe.spec.ts \
      --project=iphone-webkit --project=android-chromium --workers=1 --retries=0
  '
)
```
