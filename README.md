# HomeReel

Turn the videos on your computer into a home library: watch in the browser, on your phone or on your TV, and play several at once.

Everything stays on your own computer and home network. HomeReel looks nothing up online and never changes your video files. It needs only Node.js and ffmpeg. The interface is in English, with a button to switch to Chinese.

## Features

- **Library**: pick folders and HomeReel scans them, reads length and resolution, and makes covers. Browse by folder, tag or person; search, sort, mark favorites, edit details
- **Playback**: formats a browser cannot play (AVI, WMV, FLV, RMVB and more) are converted while they play. Preview pictures on the timeline, previous/next, multi-part videos continue by themselves
- **VR**: look around in 180° side-by-side, 360° and fisheye videos on an ordinary screen
- **Grid**: play 2 to 9 videos at the same time, landscape and portrait mixed
- **Casting**: send one video or a whole grid to the TV. Phone and computer both work as the remote, and each video in a grid can be skipped, heard or enlarged on its own
- **Phone and TV app** (Android / Google TV): finds the computer on your home network and plays the original files directly on the TV

## Getting started

You need [Node.js](https://nodejs.org) 20 or newer and [ffmpeg](https://ffmpeg.org/download.html). Either install ffmpeg so that it runs from the command line, or put it into a `bin` folder inside this project.

On Windows, double-click `start.cmd`. On other systems run:

```
node server/index.cjs
```

Then open <http://127.0.0.1:8460> on the same computer and add a folder under **Settings**.

## Phone and TV

Only the HomeReel app is allowed in by default. Approve each device once on the **Devices** page on the computer.

**Install the app** (one file for phone and TV, Android 8 or newer):

1. Download `homereel.apk` and `homereel.json` from [Releases](https://github.com/Laid-Z/homereel/releases/latest) and put both into the `android` folder of this project on your computer
2. On the phone, open `http://COMPUTER-ADDRESS:8460/app` to download and install it. On a TV, open the same address with an app such as Downloader

For a new version, replace the two files. Installed apps then offer the update when they are opened.

**Build the app yourself** (optional; Windows, with JDK 17 and the Android SDK packages `platforms;android-34` and `build-tools;34.0.0`):

```
powershell -ExecutionPolicy Bypass -File android\build.ps1 -Jdk <JDK folder> -Sdk <SDK folder>
```

The first build creates your own signing key in `android/signing`. Back it up and never publish it. Your build and the one under Releases have different signatures, so neither can update the other; uninstall one before installing the other.

**Without the app**: tick **Also allow browsers** on the Devices page and open the computer's address in the phone's browser. The device still needs approval. Casting to a TV always needs the app.

After the computer restarts, start HomeReel again so that phones and TVs can connect.

If the phone cannot find the computer, allow Node.js through the computer's firewall on private networks (TCP 8460, UDP 8461).

## Video details

Titles and dates come from the file names. For more, choose **Edit** on a video's page, or put these files next to the video:

- `NAME.nfo`: Kodi / Jellyfin format; title, date, plot, genres, tags and actors are read
- `NAME.jpg`, `NAME-poster.jpg` or `NAME-thumb.jpg`: used as the cover

## Settings

Settings are in `data/config.json` and take effect after a restart:

| Setting | Meaning |
| --- | --- |
| `port` | Web port, 8460 by default. The next two ports are used as well |
| `ffmpeg` | Full path of ffmpeg; empty means it is searched for |
| `encoder` | How videos are converted; empty means automatic. One of `h264_nvenc`, `h264_qsv`, `h264_amf`, `h264_videotoolbox`, `libx264`, `h264_mf` |
| `name` | Name of this computer in its answer to the app's search |

The library, covers and approved devices are kept in the `data` folder, which git ignores.

## Security

- Only connections from your home network are accepted. Every new device needs approval and is checked by its network hardware address
- The connection is not encrypted, so use HomeReel only on a home network you trust. **Never open its port to the internet on your router**
- Converted video is kept in memory only, 2 GB at most

## Known limits

- The grid on the web page plays only formats the browser supports. Cast to the TV, it has no such limit
- A grid on the TV is composed live by the computer. Without a dedicated graphics card, several 4K videos at once may stutter
- Fully tested only on Windows with an NVIDIA graphics card. macOS, Linux and other graphics cards are untested

## Tests

```
node test/smoke.cjs
```

Makes a few sample videos with ffmpeg, checks scanning, playback, converting, device approval and casting, and removes them afterwards.

## License

[PolyForm Noncommercial 1.0.0](LICENSE): free to use, change and share for any noncommercial purpose. **Commercial use is not allowed.**

ffmpeg is separate software with its own license and is not included.
