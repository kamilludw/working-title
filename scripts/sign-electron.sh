# macOS shows no notifications of an app whose signature leaves out its Info.plist, as in the Electron from npm. This
# signs that copy again, for this computer only. Without it everything else still works.
app=node_modules/electron/dist/Electron.app
[ -d "$app" ] || exit 0
codesign -dv "$app" 2>&1 | grep -q 'Info.plist entries' && exit 0
codesign --force --deep --sign - "$app" || true
