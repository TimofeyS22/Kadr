# V-245 — четыре среза Mobile Safari

[Исходная строка аудита](../Аудит%20—%20статус%20находок.md) называет iOS 26.1, Safari 27 и четыре среза с разными багами, без списка четырёх версий. Представители ниже выведены из [разбора Safari в проекте](../Свежий%20взгляд%20—%20цикл%201.md), V-105 и релизов WebKit. Для устройства применяется [главный путь из §4](../../docs/16-zero-problems-prompt.md) с записью устройства, iOS/Safari, сборки Kadr, файла и исхода, в том числе системных шагов «Фото».

| Срез | Почему выбран | GitHub-hosted arm64 и доступный симулятор |
| --- | --- | --- |
| 26.1 | Версия исходного стенда и представитель 26.0–26.3 из V-105 | `macos-15`, iOS 26.1. [Инвентарь](https://github.com/actions/runner-images/blob/main/images/macos/macos-15-arm64-Readme.md#installed-simulators) |
| 26.4 | После изменения порядка кадров H.264, отмеченного в разборе проекта | `macos-26`, iOS 26.4.1. [Инвентарь](https://github.com/actions/runner-images/blob/main/images/macos/macos-26-arm64-Readme.md#installed-simulators) |
| 27.0 | Начало ветки Safari 27 с изменениями декодирования и обработки медиаданных | `xcode-27`, iOS 27.0. [Инвентарь](https://github.com/actions/runner-images/blob/main/images/macos/xcode-27-arm64-Readme.md#installed-simulators), [релиз Safari](https://developer.apple.com/documentation/safari-release-notes/safari-27-release-notes) |
| 27.2 | Исправление зависания WebCodecs `VideoEncoder` на H.264 Main и High | `xcode-27`, iOS 27.2. [Инвентарь](https://github.com/actions/runner-images/blob/main/images/macos/xcode-27-arm64-Readme.md#installed-simulators), [релиз WebKit](https://webkit.org/blog/18515/webkit-features-for-safari-27-2/#media) |

В этих образах настольный Safari — 27.2, 27.2 и 27.0.1 соответственно. Образы обновляются, поэтому проверка требует совпадения версии runtime и Safari и пишет их в JSON. В последнем проверенном артефакте [E2E 46438005574](https://github.com/TimofeyS22/Kadr/actions/runs/46438005574) перечислены `iphone-webkit` и `android-chromium`, по 11 прошедших. `iphone-webkit` использует браузер из Playwright с профилем iPhone. BrowserStack объявил поддержку iOS 27, доступ аккаунта и инвентарь физических устройств для всех срезов не проверялись. [Объявление BrowserStack](https://www.browserstack.com/release-notes/en/announcing-support-for-ios-27)

## Запуск в CI

В ручном запуске **E2E (full)** выбрать `ref` сборки и одну версию в `safari_ios`. Запуск собирает сайт без моделей, открывает сборку в Mobile Safari через `simctl openurl` и сохраняет `safari-simulator-<версия>` с SHA сборки, образом, версией и сборкой iOS, моделью симулятора, версией Safari и наблюдаемыми WebCodecs API. Для iOS используется инвентарь Simulator, поскольку Safari замораживает номер ОС в User-Agent. Значение `off` и обычный push выполняют прежние E2E. [Описание User-Agent](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/)

Локально установлены macOS/Safari 26.1 и runtime iOS 26.1 (23B86). Первая попытка через SafariDriver остановилась на тайм-ауте Remote Web Inspector до открытия страницы. Окончательный вариант использует прямое открытие URL и отчёт со страницы. Workflow проверен статически. Прогона окончательного варианта на runner и подтверждения матрицы физических iPhone пока нет. Smoke проверяет запуск главной страницы, а декодирование, экспорт и системное сохранение остаются задачей версии на соответствующем устройстве.
