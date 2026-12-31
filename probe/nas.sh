#!/bin/bash
# usage: nas.sh <name> <port> <clock offset in seconds>
set -e
name=$1; port=$2; offset=$3; slow=${4:+,throttling.bps-write=$4}; dir=/tmp/nas; mkdir -p $dir; here=$PWD; cd $dir
[ -f base.img ] || curl -fsSL -o base.img https://cloud-images.ubuntu.com/minimal/releases/noble/release/ubuntu-24.04-minimal-cloudimg-amd64.img
qemu-img create -q -f qcow2 -F qcow2 -b $dir/base.img $name.img 24G
cat > $name.yaml <<Y
#cloud-config
package_update: true
packages: [samba]
write_files:
  - path: /root/smb.conf
    content: |
      [global]
      map to guest = bad user
      [share]
      path = /srv/share
      guest ok = yes
      read only = no
      force user = root
runcmd:
  - systemctl mask --now systemd-timesyncd || true
  - systemctl mask --now chrony || true
  - mkdir -p /srv/clock
  - systemd-run --unit=clock --working-directory=/srv/clock python3 -m http.server 8000
  - mkdir -p /srv/share
  - cp /root/smb.conf /etc/samba/smb.conf
  - date -s "@\$((\$(date +%s) + ($offset)))"
  - systemctl restart smbd
  - sysctl -w vm.dirty_ratio=80 vm.dirty_background_ratio=70 || true
  - touch /srv/share/ready
Y
cloud-localds $name-seed.img $name.yaml
sudo qemu-system-x86_64 -enable-kvm -cpu host -m $([ -n "$slow" ] && echo 4096 || echo 1536) -smp 2 -display none -daemonize -drive file=$name.img,if=virtio$slow -drive file=$name-seed.img,if=virtio,format=raw \
  -netdev user,id=n,hostfwd=tcp:127.0.0.1:$port-:445,hostfwd=tcp:127.0.0.1:$((port + 100))-:8000 -device virtio-net-pci,netdev=n
at=/mnt/probe/$name; sudo mkdir -p $at
for i in $(seq 100); do
  if sudo mount -t cifs //127.0.0.1/share $at -o "guest,uid=$(id -u),gid=$(id -g),noperm,port=$port" 2>/dev/null; then
    [ -f $at/ready ] && break
    sudo umount $at
  fi
  sleep 5
done
[ -f $at/ready ]
sudo umount $at; cd "$here"
bash drives.sh $name clock
real=$(bash drives.sh $name offset)
[ $((real - offset)) -ge -3 ] && [ $((real - offset)) -le 3 ]
