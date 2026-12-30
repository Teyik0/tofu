#!/bin/bash
# usage: mounts.sh <fs> make|mount|umount
fs=$1; at=/mnt/probe/$fs; img=/mnt/probe-$fs.img; own="uid=$(id -u),gid=$(id -g)"
smb() { sudo mount -t cifs "$1" "$at" -o "guest,$own,noperm$2"; }
case "$2" in
make)
  sudo mkdir -p "$at"
  case $fs in
    nfs4|nfs3|smb|smb-noserverino) sudo mkdir -p /srv/$fs; sudo chown "$(id -u):$(id -g)" /srv/$fs
      case $fs in
        nfs*) echo "/srv/$fs 127.0.0.1(rw,sync,no_subtree_check,no_root_squash)" | sudo tee -a /etc/exports; sudo exportfs -ra;;
        *) printf '[%s]\npath=/srv/%s\nguest ok=yes\nread only=no\nforce user=%s\n' "$fs" "$fs" "$(id -un)" | sudo tee -a /etc/samba/smb.conf; sudo sed -i 's/map to guest = .*/map to guest = bad user/' /etc/samba/smb.conf; sudo systemctl restart smbd; sleep 2;;
      esac;;
    *) sudo truncate -s 300M "$img"
      case $fs in
        vfat) sudo mkfs.vfat "$img";;
        exfat|exfat-fuse) sudo mkfs.exfat "$img";;
        ext4) sudo mkfs.ext4 -q -F "$img";;
        ext4-nobirth) sudo mkfs.ext4 -q -F -I 128 "$img";;
        ntfs-3g|ntfs3) sudo mkfs.ntfs -F -Q "$img";;
      esac;;
  esac;;
mount)
  case $fs in
    nfs4) sudo mount -t nfs -o vers=4.2 127.0.0.1:/srv/nfs4 "$at";;
    nfs3) sudo mount -t nfs -o vers=3 127.0.0.1:/srv/nfs3 "$at";;
    smb) smb //127.0.0.1/smb "";;
    smb-noserverino) smb //127.0.0.1/smb-noserverino ",noserverino";;
    vfat) sudo mount -t vfat -o "loop,$own" "$img" "$at";;
    exfat) sudo mount -t exfat -o "loop,$own" "$img" "$at";;
    exfat-fuse) sudo mount.exfat-fuse -o "$own,allow_other" "$img" "$at";;
    ntfs-3g) sudo mount -t ntfs-3g -o "loop,$own" "$img" "$at";;
    ntfs3) sudo mount -t ntfs3 -o "loop,$own" "$img" "$at";;
    ext4*) sudo mount -o loop "$img" "$at"; sudo chown "$(id -u):$(id -g)" "$at";;
  esac;;
umount) for i in $(seq 20); do sudo umount "$at" && exit 0; sleep 1; done; exit 1;;
esac
