#!/bin/bash
# Запуск эмулятора tb (вызывается службой emu-tb.service).
# Панель перезапускает эмулятор через systemctl stop/start emu-tb.
export ANDROID_SDK_ROOT=/opt/android/sdk
export ANDROID_HOME=/opt/android/sdk
export ANDROID_AVD_HOME=/root/.android/avd
export HOME=/root
export PATH=/opt/android/sdk/platform-tools:/opt/android/sdk/emulator:$PATH
exec /opt/android/sdk/emulator/emulator -avd tb -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect -no-snapshot -memory 4096 -cores 6 -netdelay none -netspeed full
