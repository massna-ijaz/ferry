![Ferry, a Python library that sends large files from a link straight to Google Drive, by Massna Ijaz](https://raw.githubusercontent.com/massna-ijaz/ferry/main/assets/banner.jpg)

# Ferry: save a file from a URL straight to Google Drive or OneDrive, in Python or Chrome

[![PyPI](https://img.shields.io/pypi/v/massnaijaz-ferry)](https://pypi.org/project/massnaijaz-ferry/)
[![Python](https://img.shields.io/pypi/pyversions/massnaijaz-ferry)](https://pypi.org/project/massnaijaz-ferry/)
[![Tests](https://github.com/massna-ijaz/ferry/actions/workflows/tests.yml/badge.svg)](https://github.com/massna-ijaz/ferry/actions/workflows/tests.yml)

Ferry is a Python library and command that sends a file from a link to your Google Drive or OneDrive. The file never passes through your computer: it goes from the site to Google's servers and from there to your drive. With `--background` your computer can even be off. There is also an [extension for Chrome and Edge](#send-downloads-from-chrome-to-google-drive-or-onedrive) that asks at every download where the file should go.

On 30 December 2026 an image of Ubuntu of 3.8 GB went to my Google Drive this way. Not one byte of it came through my laptop, and its SHA-256 in Drive was the one that Ubuntu gives.

It needs no server of mine and no cloud account. A small script in your own Google account ([Google Apps Script](https://developers.google.com/apps-script)) does the work, and it may use only the files that it creates itself.

## Install

```bash
pip install massnaijaz-ferry
```

It needs Python 3.11 or newer and installs no other package.

## Connect your Google account once

```bash
ferry setup
```

The command shows five steps: paste the script into a new Apps Script project, deploy it, and copy its address back. From then on the script answers only to your computer. If your system does not find the command `ferry`, write `python -m ferry` instead.

## Send a file from a link to Google Drive

```bash
ferry send https://example.com/large.zip
```

The file goes to the folder "Ferry" in your Drive. If something stops it, run the same command again: it goes on from the last part that Drive has. If the file is already there, nothing is sent twice. Put quotes around a link with `&` in it, because `&` has a meaning of its own in a terminal.

To close your laptop while Google works, let it run in the background and look later:

```bash
ferry send --background https://example.com/large.zip
ferry list
```

## Send a file from a link to OneDrive

```bash
ferry setup onedrive
ferry send --to onedrive https://example.com/large.zip
```

The first command shows a code for the sign-in page of Microsoft. The script in your Google account fetches the file for OneDrive too, so connect Google first. It gets only the address of one upload: your login stays on your computer, and Ferry may use only its own folder in OneDrive, Apps/Ferry.

With an account of a company or a school, an administrator has to allow Ferry first.

## Save a Hugging Face model or dataset to Google Drive

Paste the page of the repository. `--only` picks the files, and the folders stay as they are:

```bash
ferry send https://huggingface.co/openai-community/gpt2 --only "*.safetensors"
```

For a private or gated repository, add `--header "Authorization: Bearer YOUR_TOKEN"`. The token goes only to the site of the link. When a link leads on to another site, Ferry leaves the token out, and it never saves it.

The page of a Kaggle dataset works too, and arrives as one zip file.

## Send downloads from Chrome to Google Drive or OneDrive

Click a download button, as always. The extension asks where the file should go: this computer, Google Drive or OneDrive? If you choose a drive, your browser fetches the file and hands it over, and the file does not end up in your folder for downloads. You can also choose one place for all downloads, and then it does not ask. The [page of the extension](https://massnaijaz.xyz/ferry/extension/) shows its windows and answers the usual questions.

**Microsoft Edge:** add [Ferry from the store](https://microsoftedge.microsoft.com/addons/detail/dmeafcdchjldbcpdflimjopibmpiiijb).

**Google Chrome:** the Chrome Web Store is still checking Ferry. For now you install it by hand:

1. [Download this repository](https://github.com/massna-ijaz/ferry/archive/refs/heads/main.zip) and unpack it.
2. Open `chrome://extensions`, turn on Developer mode, choose Load unpacked and pick the folder `extension`.

Then the settings open. Press “Connect Google” or “Connect Microsoft”, choose your account and give your permission.

That is all. There is nothing to paste, and Python is not needed. You need only one of the two drives, and each can be any account of yours, also another one than in your browser. Only the drives that you have connected show up. As long as there is none, all downloads go to the computer as usual, without a question. Small files can stay on the computer too: choose 10 or 100 MB as the limit.

Your browser hands each file over to your drive, so leave it open until the file is there. If you close it in the middle, Ferry goes on when you open it again. The file uses your internet connection twice: on its way to the computer, and on its way to the drive.

If you turn on “Let Google do the work” in the settings, Google fetches the files itself. Then your internet connection stays free, and you can even turn the computer off. Google does this only for the first Google account of a browser. If Google cannot fetch a file, for example because the site wants a login, your browser does it.

The icon of Ferry shows your newest two files, and “View all downloads” those of the last week, in the drives and on this computer. Downloads to the computer can be paused, resumed and cancelled there. You can also paste a link and choose where that file should go.

Files for the computer come through Chrome, as always. If you turn on “Faster downloads to this computer” in the settings, Ferry fetches files of 10 MB and more in eight parts at once, as download managers do. That helps where a site limits the speed of each connection: from a test site that gives each one 2 MB a second, a file of 40 MB came in 2.9 seconds instead of 20. It cannot make your internet connection itself faster. The bar shows each part. Chrome then says that Ferry can read and change your data on all websites, because it has no smaller permission for this. If a site does not send parts, or if the computer has too little space for them, Chrome downloads the file alone, and the list says why. It also keeps programs such as .exe files, which it checks.

All files for the computer go to the folder for downloads that is set in Chrome. The settings of Ferry lead you there, for example if you want them on another drive.

Download managers such as IDM and FDM can take a download before Ferry sees it. The settings show the ones that Chrome has, with a button to turn each of them off and on again.

“Let Google do the work” uses a script that I have published. Google runs it in your own account and shows me neither your links nor your files.

## Use it in Python

```python
from ferry import Ferry, repo_files

ferry = Ferry()
file = ferry.send("https://example.com/large.zip", sha256="...")
print(file.name, file.link, file.checked)

for part in repo_files("https://huggingface.co/openai-community/gpt2", only="*.safetensors"):
    ferry.start(part.link, folder=part.folder, sha256=part.sha256)  # returns at once, Google goes on

ferry.send("https://example.com/large.zip", to="onedrive")
print(ferry.transfers())
```

## How fast is it?

| File from Hugging Face | Size | Time | Speed |
| --- | ---: | ---: | ---: |
| [GPT-2 for TensorFlow Lite](https://huggingface.co/openai-community/gpt2/blob/main/64-8bits.tflite) | 119 MB | 27 s | 4.4 MB/s |
| [GPT-2](https://huggingface.co/openai-community/gpt2/blob/main/model.safetensors) | 523 MB | 176 s | 3.0 MB/s |
| [Whisper large-v3](https://huggingface.co/openai/whisper-large-v3/blob/main/model.safetensors), with `--background` | 2.9 GB | 23 min | 2.2 MB/s |

I measured this on 30 December 2026 with a personal Google account, in this order. The speed of your own connection does not matter, but Google slows a script down that has sent a lot: before the second file, mine had sent almost 5 GB that day. Once Google allowed nothing more for a moment. Ferry waited and went on by itself. The file of 119 MB went to my OneDrive in 78 seconds.

## Questions

### How do I know that the file is complete?

Ferry always compares the size. It also compares a checksum if you give one or if the site sends one, as Hugging Face does for large files (SHA-256) and Google Cloud Storage for most (MD5). Google Drive works out its own checksum from the file that it has stored, and the two have to be the same. OneDrive gives no SHA-256 or MD5, so there Ferry compares only the size.

If the file on the site changes on the way, Ferry stops and does not mix the two versions.

### Does the file use my internet connection?

With the Python library, no. Your computer sends the link and asks about once a minute how far the file is. The extension fetches the files through your browser, unless you let Google do the work.

### Google says that it has not verified this app. Is that a problem?

After `ferry setup`, the app is the script that you have just pasted. Behind “Let Google do the work” in the extension it is mine, which does the same for more than one user. Both run in your own account. Choose Advanced and then “Go to Ferry”.

Until Google has checked my script, only 100 people can turn that on. The script of `ferry setup` has no such limit, and neither has the button “Connect Google” in the extension.

### Can the script see my other files in Google Drive?

No. It has the permission [`drive.file`](https://developers.google.com/workspace/drive/api/guides/api-specific-auth), which covers only the files that Ferry itself created. The same goes for the extension. The address of your own script is open, because Python has to reach it, but it answers only to the key on your computer, and it keeps only a hash of that key. `ferry setup --new-key` makes a new one. The script behind “Let Google do the work” needs no key, because Google asks who you are.

### What happens with my data?

Nothing of it goes to me. The [privacy page](https://massnaijaz.xyz/ferry/privacy/) says what stays where, and how to remove it.

### How large can a file be?

The largest one that I have tested has 3.8 GB. Before Ferry begins, it checks that your drive has enough space. Google also has [limits for scripts](https://developers.google.com/apps-script/guides/services/quotas): a free account gets 20,000 requests a day, and Ferry needs two for each 48 MB. In the background a free account can work for 90 minutes a day. When they are used up, `ferry list` says so.

### Which links do not work?

The site has to send files in parts (HTTP range requests). If it cannot, Ferry moves files of up to 48 MB only. Links that open only in a browser where you are logged in do not work either, unless a header is enough. A link that ends after some time has to live as long as the transfer. All of this is about the work that Google does. When the extension fetches a file through your browser, such links work too.

### What has been tested?

On 30 December 2026 I ran Ferry against the real Google and the real OneDrive. The command sent files of up to 119 MB from Hugging Face, Kaggle and GitHub, and the script alone the larger ones above. In a real Chrome on Linux, the extension handed over downloads from Hugging Face and GitHub.

In my own Chrome on Windows, I let Google do the work for both drives. Then I downloaded [a file of 119 MB](https://huggingface.co/openai-community/gpt2/blob/main/64-8bits.tflite) twice. The first one was in my Google Drive after 43 seconds, with the SHA-256 that Hugging Face gives. The second one was in my OneDrive after 55 seconds, in its full size. On 31 December 2026, the browser itself also handed a download over to Google Drive there.

The automatic tests use the extension in Chrome on Windows and in Microsoft Edge on Linux, with stand-ins for the sites, Google and Microsoft. The faster downloads to this computer also brought a file of 79 MB from PyPI, in Chrome on Linux.

Three things are still open. The command has run on Windows only in the automatic tests, with stand-ins for Google and Microsoft. The same goes for files that the browser itself hands over to OneDrive. And so far only I have let Google do the work in the extension, with the account that owns the script. If something goes wrong on your computer, please [open an issue](https://github.com/massna-ijaz/ferry/issues).

### What else can do this?

- [DriveFetch](https://github.com/rconpilot/DriveFetch) is a browser extension with a server. It is easier to begin with, and its server keeps a token for your Drive. You can also run that server yourself.
- [Google Colab](https://colab.research.google.com/) can mount your Drive and download into it, in a notebook that you start each time.
- [DownloadLargeFilesByUrl](https://github.com/tanaikech/DownloadLargeFilesByUrl) is for people who write their own Apps Script. It saves the parts in Drive first and joins them afterwards, and it asks for access to your whole Drive.

Ferry is for people who want nothing between them and Google.

## Author

[Massna Ijaz](https://massnaijaz.xyz) is a machine learning and deep learning engineer from Pakistan. He also wrote [Kasauti](https://massnaijaz.xyz/kasauti/), which finds hallucinations in RAG answers, [Fehrist](https://massnaijaz.xyz/fehrist/), which searches the text inside Notion pages, [Baaz](https://massnaijaz.xyz/baaz/), which names the place in a satellite picture, and [Braid](https://massnaijaz.xyz/braid/), which joins several neural networks into one classifier. You can find him on [GitHub](https://github.com/massna-ijaz) and [LinkedIn](https://www.linkedin.com/in/massna-ijaz-ba7278398/).

Ferry is not made by Google, Microsoft, Hugging Face or Kaggle. You may use it free of charge. The code is mine: before you copy, change or publish any of it, please ask for my permission, as the [license](https://github.com/massna-ijaz/ferry/blob/main/LICENSE) says.
