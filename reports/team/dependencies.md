# Зависимости — 30 ноября 2026

База `3e48d74`, исходный `package-lock.json` SHA-256 `07011313496dfd4ad522da7d504d111bf451cf6c6847069be630f3e4fc554174`. Оценка по npm audit и lockfile; установка приложения на продакшене не менялась.

## Наблюдение и кандидат

Аудит до изменения: 9 записей (8 moderate, 1 low), high/critical нет. Все затронутые копии помечены dev в lockfile. Это не девять независимых атак: счёт включает родителей уязвимых пакетов. Изменения только package.json/package-lock.json:

- Vitest и coverage-v8: 5.0.2 → 5.1.2, включая согласованные внутренние пакеты. Исправленная граница mocker начинается с 5.0.3. Две попытки узкого перехода на 5.0.3 и контроль в чистом каталоге завершились внутренней ошибкой npm `Cannot read properties of null (reading edgesOut)`; успешный совместимый minor 5.1.2 оставлен кандидатом. В проекте не найдено подключения mockerPlugin/interceptorPlugin; опубликованный статический сайт не запускает dev-server. [GHSA-qxg6-89mg-rqv8](https://github.com/advisories/GHSA-qxg6-89mg-rqv8), [GHSA-xp26-3454-mjgp](https://github.com/advisories/GHSA-xp26-3454-mjgp).
- AJV → fast-uri: 3.1.8 → 3.1.9, в исходном диапазоне родителя. Четыре записи advisory сохранены в audit-before.json, в том числе [GHSA-w74x-v6f9-j3xg](https://github.com/advisories/GHSA-w74x-v6f9-j3xg).
- @rollup/plugin-terser → serialize-javascript: 7.1.2 → 7.1.4, в исходном диапазоне родителя. [GHSA-m5mm-p8h7-m29v](https://github.com/advisories/GHSA-m5mm-p8h7-m29v).

Установка выполнена с --ignore-scripts; сторонние install hooks не запускались. Аудит после разрешения дерева: 4 moderate, 0 low/high/critical. Это состояние checkout, не утверждение о выпущенном исправлении. TypeScript, 122 test files / 815 passed / 2 skipped, lint и build прошли на свежей собственной установке. `vitest run --maxWorkers=4`; лог dependencies/checks.txt. Независимый reviewer registry подтвердил все15 диапазонов/peer и недостижимость изменённых копий из production dependency graph. Сравнение95 JS/CSS/HTML/webmanifest (включая service worker) с работающей сборкой7338619: SHA-256 всех файлов совпадает, dependencies/bundle-comparison.json. Поэтому повтор браузерного прогона только ради этого dev-only изменения не требуется. Предупреждение Node о11 pagehide listeners в тестовой среде, knip hint и существующий bundle-size warning сохранены в логе; ошибок проверок нет.

## Оставшиеся предупреждения

vite-plugin-pwa 1.3.0 → workbox-build 7.4.1 → glob 11.1.0 → minimatch 10.2.6. У Workbox диапазон glob ^11.0.1; исправления advisory начинаются с glob14.0.2 и minimatch11.0.1. Автоматический audit fix предлагает откат PWA до1.1.0. Это не применено: откат или major override может менять формирование service worker и кэша.

[Glob GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4): незавершённый обход ФС после AbortSignal. [Minimatch GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249): перерасход ресурсов на атакующем glob-шаблоне. Здесь это инструменты сборки по конфигурации репозитория; путь от пользовательского медиа к ним не найден. Предупреждения оставлены открытыми, принятия риска владельцем нет. Следующий шаг — совместимый upstream parent либо отдельно проверенный переход с тестами PWA/обновления/офлайна.

Полные исходные данные: dependencies/audit-before.json, dependencies/audit-after.json. Новая SHA-256 lockfile: `ada91651d0528210434d8960834e2bff6009673c0a992c822536f90ee90d3b8c`.

## Повторная проверка SW-DEP-1, 2026-11-30

Lockfile на7b16adf неизменён: SHA-256 ada91651d0528210434d8960834e2bff6009673c0a992c822536f90ee90d3b8c. Уязвимые копии: glob11.1.0 и minimatch10.2.6 через workbox-build7.4.1/vite-plugin-pwa1.3.0; отдельный minimatch5.1.9 не входит в новый диапазон>=7. Исправленные upstream ветки — [glob>=14.0.2](https://github.com/isaacs/node-glob/security/advisories/GHSA-3g3m-2fjr-6pw4) и [minimatch11.0.1](https://github.com/isaacs/minimatch/security/advisories/GHSA-g3hv-75wg-m249), вне диапазонов родителей. Workbox get-file-details.js вызывает globSync с заданными репозиторием шаблонами и без AbortSignal/optimizationLevel. Достижимость этих атак из пользовательского видео не найдена; это не отменяет advisory. Обновление не применялось, остаток4moderate сохранён. Изменения приложения в этой проверке отсутствуют.

## Проверка совместимого обновления, 2026-12-02

Read-only metadata check на lockfile8b17bd3 (SHA25666d20eb1cc6f53a080c91354bb615a283a85ade6e0e1b3912de5b1d67aa3e9d6). [vite-plugin-pwa2.0.0](https://registry.npmjs.org/vite-plugin-pwa) всё ещё требует workbox-build^7.4.1; [workbox-build7.4.1](https://registry.npmjs.org/workbox-build) — glob^11.0.1. Новых родителей после30ноября нет. Glob13.0.7 backport исправляет GHSA-3g3m-2fjr-6pw4, но вне диапазонаWorkbox и всё ещё требует minimatch^10.2.2; исправленный minimatch11.0.1 вне диапазонаglob11. SW-DEP-1 открыт; major override не применён, повторного audit/install не было.
