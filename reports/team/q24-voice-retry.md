# Повтор записи голоса после мгновенной остановки

На production runtime `7b16adf` исходный тест Q-24 прошёл на WebKit и Chromium. Он заканчивался после первого дубля. `19e6834` дополнительно записывает штатным `MediaRecorder` второй дубль, ждёт новый сохранённый аудиоклип и проверяет два окна экспортированного PCM по 0,5 с. Синтетический микрофон даёт первому дублю 330 Гц, второму — 440 Гц. Фон — видео без звука.

| Сценарий | WebKit | Chromium |
| --- | --- | --- |
| Штатная быстрая остановка и повтор | Короткий дубль и новый клип, экспорт 440 Гц | Короткий дубль и новый клип, экспорт 440 Гц |
| Первый дубль без данных для приложения | Один ожидаемый тост, клип не добавлен, повтор с 440 Гц | Один ожидаемый тост, клип не добавлен, повтор с 440 Гц |
| Неправильный тон второго дубля (220 Гц), порог для 440 Гц прежний | Красный, доля энергии 3,73×10⁻⁸ | Красный, доля энергии 1,18×10⁻⁷ |

В обычном повторе RMS около 0,30, доля энергии 440 Гц ≥ 0,99997 при порогах >0,03 и >0,8. Нативная запись, остановка и экспорт работали на обоих движках. Контроль пустого первого дубля снимает только его обработчик `ondataavailable` перед запуском нативного рекордера, поэтому продукт получает ноль байтов. Тест проверяет точный тост и отсутствие первого клипа. На втором дубле обработчик штатный. Это покрывает порядок событий SW-D-9 искусственным входом. Причина исторического отказа, физический микрофон и сравнение реального превью Chromium с экспортом остались вне этого контроля.

## Повтор контроля

Оба варианта используют текущую production-сборку и `silent.mp4` из обычных фикстур. Из корня рабочего дерева с локальным preview:

```sh
(
  set -eu
  empty=e2e/qa-historical-voice-empty-control.spec.ts
  wrong=e2e/qa-historical-voice-frequency-control.spec.ts
  test ! -e "$empty"
  test ! -e "$wrong"
  trap 'rm -f "$empty" "$wrong"' EXIT
  python3 - <<'PY'
from pathlib import Path

source = Path('e2e/qa-sound-record.spec.ts').read_text()
frequency = 'osc.frequency.value = ++openings === 1 ? 330 : retryTone;'
assert source.count(frequency) == 1
Path('e2e/qa-historical-voice-frequency-control.spec.ts').write_text(
    source.replace(frequency, frequency.replace('retryTone;', 'retryTone / 2;'))
)

start = '  let openings = 0;'
count = '  const quick = await audio.count();'
assert source.count(start) == source.count(count) == 1
suppress = """  const startRecorder = MediaRecorder.prototype.start;
  MediaRecorder.prototype.start = function (timeslice) {
    if (openings === 1) this.ondataavailable = null;
    startRecorder.call(this, timeslice);
  };"""
Path('e2e/qa-historical-voice-empty-control.spec.ts').write_text(
    source.replace(start, start + '\n' + suppress).replace(
        count, count + "\n  expect(quick, 'the first native recorder had no data available to the app').toBe(0);"
    )
)
PY
  export E2E_URL=http://127.0.0.1:4191/
  E2E_SLOTS=1 sh scripts/e2e-slot.sh node node_modules/@playwright/test/cli.js test \
    e2e/qa-sound-record.spec.ts "$empty" "$wrong" --grep 'a voice-over stopped at once' \
    --project=iphone-webkit --project=android-chromium --workers=1 --retries=0
)
```

## Отказ доступа, восстановление и экспорт без сети

Один сквозной тест `Q-24: microphone denial can be retried…` из `qa-sound-record.spec.ts` запущен на production-сборках с одним воркером без повторов. Первый вызов синтетического микрофона отклонён с DOMException `NotAllowedError`. Второй передаёт приложению исходную дорожку нативного `MediaStream` с тоном 330 Гц. Тест проверяет отсутствие дубля и временных ключей после отказа, состояние именно этой дорожки `live` во время записи и `ended` после Stop, затем отсутствие временных ключей.

До открытия Sounds или Record тест перезагружает проект под управлением service worker, отключает прокси обоим движкам и дополнительно переводит Chromium в offline. Добавление эффекта, отказ и повтор записи, сохранение штатного ZIP, перезагрузка стартового экрана, восстановление и экспорт проходят с отключённой сетью. Из ZIP возвращаются исходные имена, позиции и длительности обоих клипов. Экспорт декодируется в PCM.

| Production runtime, одинаковый тест `9f0ee79` | WebKit | Chromium |
| --- | --- | --- |
| `2c31c8f` | Красный только на тексте отказа | Красный только на тексте отказа |
| `b67150c` | Зелёный, Whoosh −18,73 дБ, пауза −200 дБ | Зелёный, Whoosh −18,80 дБ, пауза −200 дБ |

На старой сборке вместо подсказки о разрешении показывалось «Microphone is not available: Something went wrong. The details are under “Details”.». Мягкая проверка только этой строки позволила закончить обе старые проверки записи, дорожки, ZIP и PCM. На исправленной сборке оба PCM-окна по 0,5 с показали долю энергии 330 Гц >0,99997 и RMS около 0,30. Голос начинается в 2,0 с, эффект начинается в 0,0 с и длится 0,7 с. Продуктовая правка использует классификацию отказов доступа из Camera и сохраняет прежнее сообщение для остальных ошибок.

Для повтора соберите выбранный runtime (`npm run build`), запустите локальный preview и укажите его URL в `E2E_URL`. Для старого контроля перенесите только тест из `88a414c` и `9f0ee79` на `2c31c8f`.

```sh
E2E_SLOTS=1 sh scripts/e2e-slot.sh node node_modules/@playwright/test/cli.js test \
  e2e/qa-sound-record.spec.ts --grep 'microphone denial can be retried' \
  --project=iphone-webkit --project=android-chromium --workers=1 --retries=0
```

### Соответствие 15 пунктам

| Пункт | Проверка |
| --- | --- |
| 1 | `qa-sound-record`, 12 эффектов у иглы и записанный голос |
| 2 | Превью и файл с Whoosh и голосом, WebKit и Chromium (`414a800`) |
| 3 | Отмена и повтор в `history and persistence, capture and selection` |
| 4 | Перезагрузка в тесте истории, ZIP с обоими видами аудио в новом тесте |
| 5 | Мгновенный Stop, пустой дубль и повтор из `19e6834` |
| 6 | У SFX фиксированный каталог. Восстановление из ZIP проверяется общими тестами повреждённых архивов |
| 7 | Исходная дорожка останавливается, временный дубль удаляется на обоих движках. Физическая запись и память iPhone требуют L5 |
| 8 | Точный текст отказа и успешный повтор на обоих движках |
| 9–12 | Общие проверки участка D в матрице (ширина, доступность, RU, сетевой аудит) |
| 13 | Офлайн-добавление SFX, запись, ZIP и экспорт обоих источников с PCM-проверкой |
| 14 | Отдельного бюджета времени и памяти для записи нет. Общий адресный бюджет экспорта звука проверяет `qa-address-space`, физическое устройство остаётся в L5 |
| 15 | Произвольного ввода у каталога SFX нет, импорт архивов покрывает общий валидатор |
