# Экономия контекста и Graphify

## Проверенный инструмент

Официальный источник: https://github.com/Graphify-Labs/graphify (ветка v8, просмотренный SHA 013a6461c31da6e003c0dea191aca84c94cb8d47). CLI-пакет `graphifyy==0.9.118`, лицензия Apache-2.0; проверен через изолированный uv tool run. Полная установка skill/hooks/MCP server в глобальные настройки не выполнялась. Ничего не отправлялось в Graphify Cloud. Кодирование приложения остаётся задачей gpt-6.2-sol.

Пилот на src/ базы 486f7fb, 310 файлов: 295 code разобраны, 1 документ исключён code-only, 13 неподдерживаемых файлов исключены (включая CSS и модель), tokens.css ошибочно помечен потенциально чувствительным и исключён. 29 файлов не дали символов. Результат: 2670 узлов, 9439 связей. Локальный AST, без LLM и токенов API на построение; токены текущей сессии на исследование и чтение выдачи не измерены и не равны нулю.

Граф: `/Users/timofejsemikin/.codex/graphs/kadr-486f7fb/graphify-out/graph.json`. Исходники в графе относительно src/. Это навигация по конкретному снимку, не истина о более новой ветке. Не считать отсутствие узла отсутствием кода или дефекта. Граф не охватывает docs, scripts, e2e и CSS.

## Проверенные команды

```sh
uv tool run --from 'graphifyy==0.9.118' graphify extract /Users/timofejsemikin/Developer/kadr-intake/src --code-only --no-cluster --no-dedup --max-workers 1 --out /Users/timofejsemikin/.codex/graphs/kadr-486f7fb
uv tool run --from 'graphifyy[mcp]==0.9.118' graphify query 'exportProject FrameRenderer' --graph /Users/timofejsemikin/.codex/graphs/kadr-486f7fb/graphify-out/graph.json --budget 800
uv tool run --from 'graphifyy[mcp]==0.9.118' graphify query 'writePart readPart partStore' --graph /Users/timofejsemikin/.codex/graphs/kadr-486f7fb/graphify-out/graph.json --budget 650 --depth 1
```

Базовый пакет строит граф, но команда query падает без optional dependency anyio. Установка extra `[mcp]` в изолированное окружение исправила CLI query; сервер MCP при этом не запускается.

Выдача export нашла FrameRenderer, exportProject, MediaPool, Compositor, buildFrame с файлами и строками; подтверждено rg по исходникам. Запрос modelStore нашёл keptParts/keptFile и fallback, 17 узлов. `--budget` не является строгим потолком: инструмент показал ~1516 оценочных токенов вместо 650, поскольку оставляет связи, когда помещаются все узлы. Поэтому задавать один символ, depth 1, context call/import; не поднимать budget автоматически и не печатать полный граф.

Решение: использовать по необходимости для повторных структурных вопросов. Для известного файла/ID по-прежнему дешевле rg и ограниченное чтение. Процент экономии не измерен; рекламные 70x/80% к Kadr не применяются. Общий поиск плагинов не нашёл точного Graphify — неподходящие интеграции не подключались.

## Правила для команды

1. Сначала common.md и своё задание, потом строки реестра и нужные символы.
2. Не читать весь intake JSON/реестр/историю для одной проблемы. JSON нужен для машинного подсчёта.
3. Граф — только чтобы найти файлы; доказательство всегда проверять на HEAD своей ветки.
4. Перед новой волной после runtime-изменений ведущий решает, нужен ли новый снимок. Старый SHA не переименовывать в новый без перестроения.
5. Логи сохранять, в сообщениях — результат и ссылка. Не перекидывать всю историю агенту; fork_turns=none и ограниченный work order.
6. Не копировать модельные веса и node_modules, не индексировать worktrees, dist, fixtures и медиа. Не запускать semantic extraction docs и облако ради экономии токенов.
