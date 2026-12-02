# Q-2. Сохранение консоли при сбое аудита

В `e60bc91` оба хука завершались на первом нарушении до записи собранной консоли. Теперь `editor.spec.ts` пишет общий журнал после попытки сохранить снимок камеры и перед проверками аудита, в том числе если сохранение снимка выбросило ошибку. `qa-platform-kit.ts` сохраняет неожиданные console errors в результат конкретного теста перед проверками. Порядок проверок, исключения и пороги сохранены.

## Контроль на Mac

WebKit iPhone 15 и Chromium Pixel 7, один worker, без повторов. Весь трафик подменён через Playwright `page.route`. Каждый тест POST подтвердил ровно один перехват и ответ 200 до конца тела теста.

| Проверка | `e60bc91` | После правки |
| --- | --- | --- |
| Запрещённый POST и console error | 4 сбоя на `requests that send data`; общий журнал 0 байт, два файла kit отсутствуют | Те же 4 сбоя; console marker сохранён у каждого из четырёх тестов |
| Только console error | — | Оба editor-теста прошли и сохранили маркер; оба kit-теста упали на строгом аудите и сохранили маркер |
| Только необработанный pageerror | — | 4 сбоя на `uncaught errors in the page` |
| Чистый GET | — | 4 из 4 прошли |

Штатный код манифеста из шага `Record console audit coverage` дал `failure / true / 0` на старом контроле и `failure / true / 294` после правки на комбинированном прогоне. Поля в порядке `playwrightStep`, `editorConsoleRecorderStarted`, `consoleLogBytes`. Нулевой размер с активным recorder встречается при сбое. Результат аудита читается из `playwrightStep`.

## Повтор

В чистой временной рабочей копии с зависимостями и браузерами Playwright добавьте [суффикс контроля](q2-console-audit.spec.txt) к концу `e2e/editor.spec.ts`. Создайте `e2e/q2-local-control.spec.ts` с префиксом ниже и тем же суффиксом. Для старого исходника возьмите суффикс из коммита с этим отчётом.

```ts
import { test, expect } from '@playwright/test';
import { audits } from './qa-platform-kit';
audits();
```

В новой рабочей копии для каждого варианта:

```sh
E2E_SLOTS=1 E2E_URL=http://127.0.0.1:4265/ sh scripts/e2e-slot.sh \
  node_modules/.bin/playwright test e2e/editor.spec.ts e2e/q2-local-control.spec.ts \
  --project=iphone-webkit --project=android-chromium --workers=1 --retries=0 \
  --grep 'Q-2 control forbidden POST'
```

Запуск должен завершиться кодом 1. Сравните `test-results/console-errors.txt`, файлы `console-errors.txt` в папках kit-тестов и манифест workflow с `PLAYWRIGHT_OUTCOME=failure`. Для соседних проверок после правки используйте фильтр `Q-2 control`. Для изолированного зелёного манифеста используйте `Q-2 control clean` и `PLAYWRIGHT_OUTCOME=success` с пустым каталогом результатов. Контроль проверяет сохранение диагностики в двух хуках. Полный Q-2 этим запуском не проверен.
