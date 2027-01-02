# usage: minos.sh <old.app> <new.app> : minimum macOS of every Mach-O file, and of the app
list() {
  cd "$1"
  echo "Info.plist $(plutil -extract LSMinimumSystemVersion raw Contents/Info.plist 2>/dev/null || echo none)"
  find . -type f | sort | while read -r file; do
    file -b "$file" | grep -q Mach-O || continue
    echo "$file $(otool -l "$file" | awk '/LC_BUILD_VERSION/{b=1} /LC_VERSION_MIN_MACOSX/{m=1} b&&$1=="minos"{printf "minos %s ",$2} b&&$1=="sdk"{printf "sdk %s ",$2; b=0} m&&$1=="version"{printf "minos %s ",$2; m=0}')"
  done
}
(list "$1") > old.minos; (list "$2") > new.minos
sed 's/^/PROBE 0.6.4 /' old.minos; sed 's/^/PROBE 0.6.5 /' new.minos
strip() { sed 's/sdk [0-9.]* //g' "$1"; }
if diff <(strip old.minos) <(strip new.minos) > minos.diff; then echo "PROBE minimum macOS: the same everywhere"; else sed 's/^/PROBE differs /' minos.diff; fi
