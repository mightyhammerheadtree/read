@echo off
rem Amalgam launcher - starts the local server and opens the app.
cd /d "%~dp0"
start "" http://localhost:5199
node server.js
