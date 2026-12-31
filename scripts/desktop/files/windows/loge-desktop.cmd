@echo off
rem Loge Desktop in a terminal: loge-desktop [start|stop|restart|status|help] [--no-browser]. The menu entry runs Loge.exe.
"%~dp0runtime\node.exe" --disable-warning=ExperimentalWarning "%~dp0app\src\desktop\main.ts" %*
