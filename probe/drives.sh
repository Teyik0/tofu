#!/bin/bash
# usage: drives.sh <fs> make|mount|umount|drop
fs=$1; img=/tmp/probe-$fs; own="uid=$(id -u),gid=$(id -g)"
if [ "$(uname)" = Darwin ]; then
  at=/private/tmp/probe/$fs
  case "$2" in
  make) mkdir -p "$at"; rm -f "$img.dmg"
    case $fs in exfat) hdiutil create -size 200m -fs ExFAT -volname PROBE "$img.dmg";; vfat) hdiutil create -size 200m -fs "MS-DOS FAT32" -volname PROBE "$img.dmg";; esac;;
  mount) hdiutil attach -nobrowse -mountpoint "$at" "$img.dmg";;
  umount) for i in $(seq 20); do hdiutil detach "$at" && exit 0; sleep 1; done; exit 1;;
  drop) sync; sudo purge;;
  esac
  exit
fi
at=/mnt/probe/$fs
case $fs in smb-ahead) port=1446;; smb-behind) port=1447;; smb-equal) port=1448;; smb-slow) port=1449;; esac
case "$2" in
offset) echo $(( $(date -d "$(curl -sI http://127.0.0.1:$((port + 100))/ | tr -d '\r' | sed -n 's/^Date: //p')" +%s) - $(date +%s) ));;
clock) [ -z "$port" ] || echo "PROBE clock $fs server minus client: $(bash "$0" $fs offset) s";;
make) sudo mkdir -p "$at"
  case $fs in smb-ahead|smb-behind|smb-equal|smb-slow) exit 0;; esac
  case $fs in
    smb-clock) sudo mkdir -p /srv/$fs /tmp/clock/private /tmp/clock/run; sudo rm -rf /srv/$fs/*; sudo chown "$(id -u):$(id -g)" /srv/$fs /tmp/clock
      printf '[global]\nmap to guest = bad user\nsmb ports = 1445\nprivate dir=/tmp/clock/private\nlock dir=/tmp/clock/run\nstate directory=/tmp/clock/run\ncache directory=/tmp/clock/run\npid directory=/tmp/clock/run\n[smb-clock]\npath=/srv/smb-clock\nguest ok=yes\nread only=no\nforce user=%s\n' "$(id -un)" | sudo tee /tmp/clock/smb.conf > /dev/null
      sudo pkill -f clock/smb.conf; (sudo setsid faketime -f '+300s' smbd -F --no-process-group -s /tmp/clock/smb.conf > /tmp/clock/log 2>&1 &); sleep 4;;
    smb*) sudo mkdir -p /srv/$fs; sudo rm -rf /srv/$fs/*; sudo chown "$(id -u):$(id -g)" /srv/$fs
      grep -q "^\[$fs\]" /etc/samba/smb.conf || printf '[%s]\npath=/srv/%s\nguest ok=yes\nread only=no\nforce user=%s\n' "$fs" "$fs" "$(id -un)" | sudo tee -a /etc/samba/smb.conf
      sudo sed -i 's/map to guest = .*/map to guest = bad user/' /etc/samba/smb.conf; sudo systemctl restart smbd; sleep 2;;
    *) sudo rm -f "$img.img"; sudo truncate -s 200M "$img.img"; [ $fs = vfat ] && sudo mkfs.vfat "$img.img" || sudo mkfs.exfat "$img.img";;
  esac;;
mount)
  case $fs in
    smb-ahead) sudo mount -t cifs //127.0.0.1/share "$at" -o "guest,$own,noperm,port=1446";;
    smb-behind) sudo mount -t cifs //127.0.0.1/share "$at" -o "guest,$own,noperm,port=1447";;
    smb-equal) sudo mount -t cifs //127.0.0.1/share "$at" -o "guest,$own,noperm,port=1448";;
    smb-slow) sudo mount -t cifs //127.0.0.1/share "$at" -o "guest,$own,noperm,port=1449";;
    smb) sudo mount -t cifs //127.0.0.1/smb "$at" -o "guest,$own,noperm";;
    smb-clock) sudo mount -t cifs //127.0.0.1/smb-clock "$at" -o "guest,$own,noperm,port=1445" || { sudo tail -20 /tmp/clock/log; exit 1; };;
    smb-noserverino) sudo mount -t cifs //127.0.0.1/smb-noserverino "$at" -o "guest,$own,noperm,noserverino";;
    *) sudo mount -t $fs -o "loop,$own" "$img.img" "$at";;
  esac;;
umount) for i in $(seq 20); do sudo umount "$at" && exit 0; sleep 1; done; exit 1;;
drop) sync; echo 3 | sudo tee /proc/sys/vm/drop_caches;;
esac
