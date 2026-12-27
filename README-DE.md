![Image](img/banner.png?raw=true)

<img src="https://img.shields.io/badge/License-GPLv3-blue"> <img src="https://img.shields.io/badge/Device-Raspberry%20Pi%203B%2B%20%2F%204B-red"> <img src="https://img.shields.io/badge/Made%20In%20Hong%20Kong-香港開發-blueviolet">

[English](README.md) | [繁體中文](README-zh-TW.md) | **Deutsch**

ArozOS ist ein selbst gehostetes Web-Desktop- und NAS-Betriebssystem, geschrieben in Go. Es läuft auf Ihrem eigenen Server, vom Raspberry Pi bis zur Rack-Maschine, und öffnet sich in jedem Browser. Dateien, Medien, Dokumente, KI und Werkzeuge für Maker stecken in einer einzigen eigenständigen Binärdatei.

**[Website](https://os.aroz.org)** | **[Download](https://github.com/tobychui/arozos/releases)** | **[Entwicklerdokumentation](https://aroz-online.github.io/ArozOS-Developers/)** | **[Telegram](https://t.me/ArOZBeta)**

## Funktionen

Mit **[Neu]** markierte Punkte sind kürzlich hinzugekommen.

| Bereich | Funktionen |
|---|---|
| **Desktop** | Web-Desktop mit schwebenden Fenstern, durchsuchbarem Startmenü und Schnelleinstellungen<br>Helles und dunkles Design<br>Touchfreundliche mobile Oberfläche, die sich zum Startbildschirm hinzufügen lässt<br>**[Neu]** Geführte Einrichtung neuer Installationen: Servername, Datenträger, Benutzer und Dateifreigabe |
| **Speicher und Dateifreigabe** | Lokale Datenträger (ext4, NTFS, exFAT, FAT32) und entfernte Dateisysteme (WebDAV, SMB, SFTP, FTP, S3)<br>Dateiserver: WebDAV, SFTP, FTP, TFTP, Syncthing und ein einfacher HTTP-Verzeichnisserver für ältere Geräte<br>Freigabe per Link, an angemeldete Benutzer, an eine Gruppe oder an bestimmte Personen<br>Software-RAID mit mdadm unter Linux, Speicherkontingente pro Benutzer, Versionsverlauf und Papierkorb<br>**[Neu]** Neu gestalteter Dateimanager<br>**[Neu]** Eingebauter SMB-Server (experimentell): Dateifreigabe für Windows und macOS ohne Samba-Installation, mit Vorgängerversionen und Time Machine<br>**[Neu]** Zugriffsliste mit Lese- und Schreibrechten für jedes Laufwerk und ein Laufwerk *Shared with me*<br>**[Neu]** Drive: ein dateizentrierter Cloud-Speicher als Arbeitsbereich für alle, die keinen Desktop brauchen<br>**[Neu]** Sync Server für die nächtliche Sicherung von Handyfotos |
| **Office, PDF und Mail** | **[Neu]** Docs, Sheets und Slides: speichern als Word-, Excel- und PowerPoint-Dateien, öffnen ältere Office- und OpenDocument-Formate und exportieren PDF<br>**[Neu]** PDF-Betrachter und PDF-Editor<br>**[Neu]** Mail: IMAP- / SMTP-Client mit Anmeldung über Google und Microsoft, Senden rückgängig machen, geplantes Senden, Labels und Zurückstellen<br>**[Neu]** Calendar mit CalDAV-Synchronisation, Reminders, Chatspace und Videokonferenzen mit MeetRoom<br>Notes und Web Builder |
| **Medien** | Musicify, Movie, Photo und Camera<br>Arozcast macht aus einem Fernseher, Projektor oder alten Tablet einen Empfänger<br>**[Neu]** Codec-abhängige Videowiedergabe mit HLS, eingebettete Untertitel und Vorschaubilder auf der Zeitleiste in Movie<br>Audio Studio und FFmpeg Factory<br>**[Neu]** Cine Studio und Photo Studio (PSD-Dateien mit Ebenen und RAW-Entwicklung) |
| **KI** | **[Neu]** Agents chattet mit Ollama, LM Studio, OpenAI, Claude oder jedem kompatiblen Modell, lokal oder in der Cloud, und arbeitet für Sie mit Terminal, Skripten, Dateien, Websuche und Systemeinstellungen<br>**[Neu]** Fertige Skills: Dokumente in PDF, Video, Audio und Fotos umwandeln, Text aus Bildern lesen<br>**[Neu]** Gedächtnis und Skills für spätere Chats, private Chats werden nie gespeichert<br>**[Neu]** Preise, Kontingente und Nutzungsübersicht für Administratoren |
| **Maker und Entwickler** | **[Neu]** 3D Modeler, 3D Viewer und Gerber Viewer<br>**[Neu]** Code Studio und GitApp (ohne `git`-Installation)<br>AGI: serverseitiges JavaScript (ECMA5) mit Bibliotheken für Dateien, Datenbanken, Bilder, Archive, HTTP, SQLite, Git, Mail und KI<br>WebApps in HTML und JavaScript, Serverless-Endpunkte und geplante Aufgaben<br>Terminal und SQLite Admin<br>Subservices (Binärprogramme hinter einem Reverse-Proxy) funktionieren weiterhin, sind aber **veraltet**; verwenden Sie für neue Projekte eine WebApp oder eine Container App |
| **Container und Cluster** | **[Neu]** Docker-Container, Images und Compose-Stacks verwalten<br>**[Neu]** Container Apps: jeden Webserver über den ArozOS-Port veröffentlichen, damit Benutzer ihn an den Desktop anheften können<br>**[Neu]** Cluster: mehrere ArozOS-Server zu einem verbinden, mit einem gemeinsamen, replizierten Laufwerk `cluster:/` und Jobs, die auf dem am besten geeigneten Knoten laufen ([Whitepaper](docs/ArozOS-Cluster-Whitepaper.md), auf Englisch) |
| **Netzwerk und Sicherheit** | Erkennung über mDNS und SSDP, UPnP-Portweiterleitung, WLAN-Verwaltung (wpa_supplicant oder nmcli) und Netzwerkstatistik in Echtzeit<br>Statischer Webserver mit persönlicher Homepage für jeden Benutzer<br>Benutzer und Berechtigungsgruppen, OAuth, LDAP, Token für automatische Anmeldung<br>IP-Positiv- und Sperrlisten, exponentielle Anmeldeverzögerung, HTTPS mit eigenem Zertifikat |

## Systemanforderungen

| | |
|---|---|
| Minimum | 512 MB Arbeitsspeicher und 1,5 GB Speicherplatz (z. B. Raspberry Pi Zero W) |
| Empfohlen | 4 GB Arbeitsspeicher oder mehr (z. B. Raspberry Pi 4 / 5 oder ein x86-Mini-PC) |
| Betriebssystem | Debian-basiertes Linux (Debian, Ubuntu, Raspberry Pi OS, Armbian), Windows oder macOS. Einige Hardwarefunktionen gibt es nur unter Linux |
| Optional | ffmpeg (Medienkonvertierung), mdadm (RAID), nmcli oder wpa_supplicant (WLAN), Docker (Container; unter macOS mit Docker Desktop, OrbStack oder Colima) |
| Client | Jeder moderne Browser auf Computer, Tablet oder Smartphone |

## Aus dem Quellcode bauen

Erfordert Go 1.26 oder höher (siehe [Installationsanleitung](https://dev.to/tobychui/install-go-on-raspberry-pi-os-shortest-tutorial-4pb)). ffmpeg, wpa_supplicant und nmcli sind optional.

Mit den folgenden Befehlen bauen Sie das System

```bash
git clone https://github.com/tobychui/arozos
cd ./arozos/src/
go mod tidy
go build
./arozos 
#sudo ./arozos aktiviert die Hardware- und WLAN-Verwaltung
```

(Ja, es ist so einfach)

## Installation mit vorkompilierten Binärdateien

### Linux (armv6 / v7, arm64 und amd64)

*(z. B. Raspberry Pi 4B, Raspberry Pi Zero W, Orange Pi oder ein kleiner VPS; nur mit Debian-basiertem Linux getestet)*

Installieren Sie die neueste Version von Raspberry Pi OS / Armbian / Debian auf einer SD-Karte oder einem Startlaufwerk und starten Sie das System. Verbinden Sie sich nach der Einrichtung per SSH (oder nutzen Sie das Terminal auf dem Desktop) und geben Sie folgenden Befehl ein

```bash
wget -O install.sh https://raw.githubusercontent.com/tobychui/arozos/master/installer/install.sh && bash install.sh
```

und folgen Sie den Anweisungen auf dem Bildschirm.

Wenn Sie die Installation als systemd-Dienst gewählt haben, prüfen Sie den Status mit

```
sudo systemctl status arozos
```

Andernfalls starten Sie ArozOS von Hand

```
cd ~/arozos
sudo ./arozos
# oder, falls der Launcher installiert ist
sudo ./launcher
```

Je nach Rechenleistung und Datenträgergeschwindigkeit dauert es nach der Installation eine Weile, bis ArozOS die benötigten Dateien entpackt hat. Warten Sie etwa 3 bis 5 Minuten und öffnen Sie dann folgende Adresse, um das Administratorkonto anzulegen. Die Einrichtung führt Sie anschließend durch Datenträger, Benutzer und Dateifreigabe.

```
http://{IP_Adresse_Ihres_Hosts}:8080/
```

Hinweis: Wenn Ihr Browser den User-Agent verbirgt, können Sie mit diesen Links von Hand zwischen mobiler und Desktop-Oberfläche wechseln.
- Mobil: http://localhost:8080/mobile.system
- Desktop: http://localhost:8080/desktop.system

Zum Deinstallieren verwenden Sie das Deinstallationsskript im Ordner `installer`.

### Windows (amd64)

Unter Windows fügen Sie ffmpeg zur Umgebungsvariable %PATH% hinzu und folgen dann den Schritten unten.

#### FFMPEG zu %PATH% hinzufügen
Laden Sie die vorkompilierte Version von https://www.ffmpeg.org/ nach C:\ffmpeg\ herunter. Nach dem Entpacken sollte ffmpeg.exe unter C:\ffmpeg\bin\ liegen.

Öffnen Sie "Systemeigenschaften" > "Umgebungsvariablen" > "Systemvariablen" > "Bearbeiten" und fügen Sie "C:\ffmpeg\bin\" zur Liste hinzu. Speichern, die Fenster schließen und den PC neu starten.

#### ArozOS installieren
1. Legen Sie einen Ordner an, dessen Name keine Leerzeichen und nur ASCII-Zeichen enthält
2. Laden Sie arozos_windows_amd64.exe von der [Release-Seite](https://github.com/tobychui/arozos/releases) herunter
3. Laden Sie web.tar.gz von der Release-Seite herunter
4. Legen Sie beide Dateien in den Ordner aus Schritt 1
5. Starten Sie ArozOS mit einem Doppelklick auf die exe-Datei
6. Klicken Sie auf "Zugriff zulassen", falls die Windows-Firewall ArozOS blockiert
7. Öffnen Sie ```http://localhost:8080/``` im Browser, um das Administratorkonto anzulegen

**Einige Funktionen sind unter Windows nicht verfügbar**

**Die Version für Windows arm64 ist experimentell und ungetestet**

### macOS (Apple Silicon und Intel)

1. Laden Sie `web.tar.gz` und die Binärdatei `arozos_darwin_arm64` oder `arozos_darwin_amd64` von der [Release-Seite](https://github.com/tobychui/arozos/releases) in denselben Ordner
2. Führen Sie in diesem Ordner im Terminal `chmod +x arozos_darwin_*` aus und starten Sie die Datei
3. Falls macOS den Start blockiert, erlauben Sie ihn unter Systemeinstellungen > Datenschutz & Sicherheit
4. Öffnen Sie `http://localhost:8080/`, um das Administratorkonto anzulegen

### OpenWRT (mipsle) / Linux (riscv64, loong64)

Die Versionen für OpenWRT und Linux riscv64/loong64 sind experimentell und können seltsame Fehler enthalten. Wenn Sie diese Builds testen oder pflegen möchten, kontaktieren Sie mich direkt.

```
wget -O arozos {Pfad_der_Binärdatei_aus_dem_Release}
wget -O web.tar.gz {Pfad_von_web.tar.gz_aus_dem_Release}
chmod -x ./arozos
sudo ./arozos
```

### Docker

Danke an SysAdmin74 für das Dockerfile für ArozOS. Sie finden es [hier (in Arbeit)](https://github.com/SysAdmin74/ArozOS-Docker).

## Screenshots

<img src="docs/img/shots/desktop.webp" alt="ArozOS Web-Desktop" width="100%">

<img src="docs/img/shots/file-manager.webp" alt="Dateimanager" width="100%">

<img src="docs/img/shots/office.webp" alt="Office-Paket auf dem Desktop" width="100%">

<img src="docs/img/shots/media-players.webp" alt="Musicify und Movie" width="100%">

Alle Teile des Systems zeigt die **[Screenshot-Galerie](screenshots.md)** (auf Englisch).

## Die ArozOS-Plattform starten

### Unterstützte Startparameter

Die folgenden Startparameter werden unterstützt (v3.0.5). Die Liste Ihrer Version zeigt `./arozos -h` (auf Englisch).

<details>
<summary>Alle Startparameter anzeigen</summary>

```
  -allow_autologin
      Allow RESTFUL login redirection that allow machines like billboards to login to the system on boot (default true)
  -allow_iot
      Deprecated and ignored: IoT support has been removed
  -allow_mdns
      Enable MDNS service. Allow device to be scanned by nearby ArOZ Hosts (default true)
  -allow_pkg_install
      Allow the system to install package using Advanced Package Tool (aka apt or apt-get) (default true)
  -allow_ssdp
      Enable SSDP service, disable this if you do not want your device to be scanned by Windows's Network Neighborhood Page (default true)
  -allow_upnp
      Enable uPNP service, recommended for host under NAT router
  -arozcast_turn
      Enable the built-in Arozcast TURN relay so WebRTC screen share works over the Internet / behind NAT (default true)
  -arozcast_turn_port int
      Listening port (UDP and TCP) for the built-in Arozcast TURN relay (default 3478)
  -arozcast_turn_publicip string
      Public IP or hostname advertised by the Arozcast TURN relay. Leave empty to auto-detect the outbound interface address (set this when the host is behind NAT)
  -arozcast_turn_tls
      Also serve TURN-over-TLS (TURNS) so screen share traverses restrictive firewalls that only allow outbound TLS. Uses the system TLS certificate (-cert/-key); a no-op when no certificate can be loaded (default true)
  -arozcast_turn_tls_port int
      Listening TCP port for the Arozcast TURN-over-TLS (TURNS) relay. Set to 443 to share the standard HTTPS port for maximum firewall traversal (default 5349)
  -beta_scan
      Allow compatibility to ArOZ Online Beta Clusters
  -bufffile_size int
      Maxmium buffer file size (in MB) for buffer required file system abstractions (default 25)
  -buffpool_size int
      Maxmium buffer pool size (in MB) for buffer required file system abstractions (default 1024)
  -cert string
      TLS certificate file (.crt) (default "localhost.crt")
  -console
      Enable the debugging console.
  -dir_list
      Enable directory listing (default true)
  -disable_cluster
      Disable the cluster features (joining, the cluster:/ drive, cluster jobs and their settings pages)
  -disable_http
      Disable HTTP server, require tls=true
  -disable_ip_resolver
      Disable IP resolving if the system is running under reverse proxy environment
  -disable_subservice
      Disable subservices completely
  -enable_buffpool
      Enable buffer pool for buffer required file system abstractions (default true)
  -enable_docker
      Enable Docker container/compose management if Docker is detected on host (default true)
  -enable_hwman
      Enable hardware management functions in system (default true)
  -enable_pwman
      Enable power management of the host system (default true)
  -force_mac string
      Force MAC address to be used for discovery services. If not set, it will use the first NIC
  -gzip
      Enable gzip compress on file server (default true)
  -homepage
      Enable user homepage. Accessible via /www/{username}/ (default true)
  -host string
      Listening host for HTTP server
  -hostname string
      Default name for this host (default "My ArOZ")
  -iobuf int
      Amount of buffer memory for IO operations (default 1024)
  -key string
      TLS key file (.key) (default "localhost.key")
  -log_format string
      Console log output format: text or json (default "text")
  -logging
      Enable logging to file for debug purpose (default true)
  -max_upload_size int
      Maxmium upload size in MB. Must not exceed the available ram on your system (default 8192)
  -ntt int
      Nightly tasks execution time. Default 3 = 3 am in the morning (default 3)
  -port int
      Listening port for HTTP server (default 8080)
  -public_reg
      Enable public register interface for account creation
  -root string
      User root directories (default "./files/")
  -session_key string
      Session key, must be 16, 24 or 32 bytes long (AES-128, AES-192 or AES-256). Leave empty for auto generated.
  -skip_mdadm_reload
      Skip mdadm reload config during startup, might result in werid RAID device ID in some Linux distro
  -smb_capture string
      Write a debug capture and trace log of the SMB server to this folder. Holds file names, for an admin only
  -storage_config string
      File location of the storage config file (default "./system/storage.json")
  -tls
      Enable TLS on HTTP serving (HTTPS Mode)
  -tls_port int
      Listening port for HTTPS server (default 8443)
  -tmp string
      Temporary storage, can be access via tmp:/. A tmp/ folder will be created in this path. Recommend fast storage devices like SSD (default "./")
  -tmp_time int
      Time before tmp file will be deleted in seconds. Default 86400 seconds = 24 hours (default 86400)
  -upload_async
      Enable file upload buffering to run in async mode (Faster upload, require RAM >= 8GB)
  -upload_buf int
      Upload buffer memory in MB. Any file larger than this size will be buffered to disk (slower). (default 25)
  -uuid string
      System UUID for clustering and distributed computing. Only need to config once for first time startup. Leave empty for auto generation.
  -version
      Show system build version
  -wlan_interface_name string
      The default wireless interface for connecting to an AP (default "wlan0")
  -wpa_supplicant_config string
      Path for the wpa_supplicant config (default "/etc/wpa_supplicant/wpa_supplicant.conf")
```

</details>

Beispiele

```
//ArozOS auf dem Standard-Webport starten
./arozos -port 80

//HTTPS statt HTTP verwenden
./arozos -tls=true -tls_port 443 -key mykey.key -cert mycert.crt -disable_http=true

//HTTPS- und HTTP-Server auf zwei verschiedenen Ports starten
./arozos -port 80 -tls=true -key mykey.key -cert mycert.crt -tls_port 443

//Maximale Upload-Größe auf 25 MB ändern
./arozos -max_upload_size 25
```

### ArozOS Launcher

Der Launcher wird für OTA-Updates benötigt, damit Sie sich nicht jedes Mal per SSH anmelden müssen. Sie können ihn mit dem Installationsskript oder von Hand installieren. Mehr dazu im folgenden Repository.

https://github.com/aroz-online/launcher

### Speicherkonfiguration

Öffnen Sie System Settings > Disk & Storage > System Storage Pools, klicken Sie auf **Add drive** und folgen Sie den Schritten.

- Name: Name des Laufwerks in ArozOS (z. B. Movie Storage)
- Drive ID: eindeutig, nur ASCII und ohne Leerzeichen. Die Dateien des Laufwerks liegen unter `id:/` (z. B. `movie:/`)
- Protokoll / Dateisystem: das Format eines lokalen Datenträgers oder SMB, WebDAV, FTP, SFTP oder S3 für ein entferntes Laufwerk
- Pfad oder Serveradresse: der Einhängepfad eines lokalen Datenträgers **im Host-Betriebssystem** oder die Adresse des entfernten Servers. Beispiele
  - Lokaler Datenträger (ntfs / ext4 usw.): /media/storage1
  - WebDAV: https://example.com/webdav/storage
  - FTP / SFTP: 192.168.1.220:2022
  - SMB: 192.168.0.110/MyShare
    (Dabei ist "MyShare" eine der Freigaben, die der Datei-Explorer unter \\\\192.168.0.110\ anzeigt)
- Benutzername und Passwort: Ihr Konto auf dem entfernten Server (nur Netzlaufwerke)
- Ordnerstruktur
  - Ein gemeinsamer Ordner: Alle, die das Laufwerk nutzen dürfen, sehen dieselben Dateien
  - Ein Ordner pro Benutzer: Jeder sieht nur seinen eigenen Ordner
- Schreibgeschütztes Laufwerk: Niemand kann Dateien auf diesem Laufwerk ändern

Lokale Datenträger kann ArozOS auch selbst einhängen (Gerät, Einhängepunkt und Einhängen beim Start). Lassen Sie diese Angaben weg, wenn der Datenträger bereits über /etc/fstab eingehängt wird. Ein Datenträger, den die ArozOS-Option -root benötigt, kann nicht automatisch eingehängt werden.

Wer ein Laufwerk nutzen darf, legt dessen Zugriffsliste fest: eine Stufe für jede Berechtigungsgruppe und eine Standardstufe für alle anderen.

### Dateiserver

Dateien aus ArozOS lassen sich auf verschiedene Arten teilen.

- Freigabe: Klicken Sie im Dateimanager mit der rechten Maustaste auf eine Datei und wählen Sie Share. Mit Ihnen geteilte Dateien erscheinen unter *Shared with me*.
- Benutzerkonten: Legen Sie ein Konto für die Person an, die auf Ihre Dateien zugreifen soll, und begrenzen Sie den Zugriff über Berechtigungsgruppen und die Zugriffslisten der Laufwerke
- Netzwerk-Dateiserver: Legen Sie einen gemeinsamen Benutzer in einer Berechtigungsgruppe mit eingeschränktem Zugriff an und aktivieren Sie den Dateiserver unter System Settings > Networks & Connections > File Servers > SMB / WebDAV / SFTP / FTP. Folgen Sie der Anleitung auf dem Bildschirm.
- Server für alte Browser: Teilen Sie Dateien mit älteren Geräten über einfaches HTTP mit Basic Auth. Aktivierung unter System Settings > Networks & Connections > File Servers > Directory Server. Die Anmeldung erfolgt mit Ihrem ArozOS-Konto.

## WebApp-Entwicklung

Mehr dazu in der [Entwicklerdokumentation](https://aroz-online.github.io/ArozOS-Developers/) und der [AGI-API-Referenz](src/mod/agi/README.md) (beide auf Englisch).

## Weitere Ressourcen

Weitere WebApps (Installation über die Systemeinstellungen) und Subservices (veraltet) finden Sie in unserer Sammlung:
https://github.com/aroz-online/WebApp-and-Subservice-Index

## Community / Fragen und Antworten

### Direkter Kontakt

Sie erreichen die Autoren über [Telegram](https://t.me/ArOZBeta)! Wir freuen uns über jede Art von Rückmeldung und Fragen.

### Hardware-Kompatibilität

Verwenden Sie ArozOS auf etwas anderem als einem Raspberry Pi? Zeigen Sie uns Ihre Serverkonfiguration und Hardwaredaten!

https://github.com/tobychui/arozos/issues/50

### Verwandte Artikel

Wenn Sie Anleitungen suchen oder Hilfe bei kleineren Problemen brauchen, lesen Sie diese Artikel unserer Benutzer. (Vielen Dank fürs Teilen dieses Projekts :D )

#### Englisch
- [The web desktop tool you need to know about](https://www.studytonight.com/post/the-web-desktop-tool-you-need-to-know-about)
- [I write my own web desktop OS for 3 years and this is what it looks like now ](https://dev.to/tobychui/i-write-my-own-web-desktop-os-for-3-years-and-this-is-what-it-looks-like-now-2903)

#### Chinesisch

- [ArozOS+树莓派打造随身NAS（避坑专用）](http://web.archive.org/web/20250104032024/https://blog.csdn.net/m0_37728676/article/details/113876815)
- [ArozOS+树莓派小型NAS](http://www.huajia.online/2021/10/23/ArozOS-%E6%A0%91%E8%8E%93%E6%B4%BE%E5%B0%8F%E5%9E%8BNAS/)
- [树莓派 Arozos 指北](https://xlog.pi-dal.com/ArozOS-RPI-Tutorial)
- [Linux:ArozOS 安裝與建立開機自啟動服務](https://pvecli.xuan2host.com/linux-arozos-install-service/)

#### Japanisch
- [WebデスクトップOSのArozOSをインストール](https://minokamo.tokyo/2024/02/06/6901/)
- [ラズパイで動く、高機能WebGUI付きNAS「ArozOS」で遊ぶ](https://www.my-hacks.info/2023/02/08/post-2165/)
  
#### Portugiesisch

- [DESKTOP WEB construído e desenvolvido na LINGUAGEM GO](https://www.youtube.com/watch?v=C42UdgOySY)

Haben Sie einen Artikel über ArozOS geschrieben? Erstellen Sie gerne einen PR!

## Kauf mir einen Kaffee

Ich arbeite an diesem Projekt als Hobby / Nebenprojekt und ich bin nicht wirklich daran interessiert, Spenden für dieses Projekt zu sammeln.

## Lizenz

Der Lizenztext bleibt im englischen Original.

### Source Code

ArozOS - General purpose cloud desktop platform
Copyright (C) 2023  tobychui

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License version 3 as published by the Free Software Foundation.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General Public License for more details.

You should have received a copy of the GNU General Public License along with this program.  If not, see <https://www.gnu.org/licenses/>.

### Documentations

Copyright (C)  2023 tobychui
Permission is granted to copy, distribute and/or modify this document
under the terms of the GNU Free Documentation License, Version 1.3
or any later version published by the Free Software Foundation;
with no Invariant Sections, no Front-Cover Texts, and no Back-Cover Texts.
A copy of the license is included in the section entitled "GNU
Free Documentation License".

### Artwork and Mascot Design

Copyright (C)  2023 tobychui, All Right Reserved
