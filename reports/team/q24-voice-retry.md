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
