#!/usr/bin/env bash
# Run on a dedicated emulator with the signed APK already installed.
set -eu
: "${ANDROID_SERIAL:?Select the test emulator with ANDROID_SERIAL}"
package=app.questlog.client
adb shell am force-stop "$package"
adb shell am start -W -n "$package/.MainActivity"
for attempt in {1..15}; do
  sleep 1
  adb shell pidof "$package" >/dev/null || { echo 'QuestLog stopped during launch' >&2; exit 1; }
  tree=$(timeout 5 adb exec-out uiautomator dump /dev/tty || true)
  if [[ $tree == *'package="app.questlog.client"'* && $tree == *'class="android.widget.EditText"'* && $tree == *'Добавить задачу'* ]]; then
    echo 'QuestLog: task input visible'
    exit 0
  fi
done
echo 'QuestLog did not render the task input' >&2
exit 1
