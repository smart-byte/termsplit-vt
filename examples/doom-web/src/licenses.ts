import { LICENSES_HTML } from "virtual:licenses";
import { linkLanguages, localize, shared } from "./text";

const table = {
  ...shared,
  pageTitle: ["Licenses and source of the Doom demo", "Lizenzen und Quellcode der Doom-Demo"],
  heading: ["Licenses and source", "Lizenzen und Quellcode"],
  intro: [
    "The page runs a Linux kernel (<code>linux.wasm.gzip</code>) and loads the game data (<code>freedoom1.wad.gzip</code>). The source of the kernel and of the other programs is in these archives:",
    "Die Seite führt einen Linux-Kernel (<code>linux.wasm.gzip</code>) aus und lädt die Spieldaten (<code>freedoom1.wad.gzip</code>). Der Quellcode des Kernels und der übrigen Programme liegt in diesen Archiven:",
  ],
  archiveSources: [
    '<a href="sources.tar.xz">sources.tar.xz</a>: patches, build scripts, configuration, this project\'s programs, the BusyBox archive',
    '<a href="sources.tar.xz">sources.tar.xz</a>: Patches, Build-Skripte, Konfiguration, die Programme dieses Projekts, das BusyBox-Archiv',
  ],
  archiveKernel: [
    '<a href="linux-source.tar.xz">linux-source.tar.xz</a>: the kernel source the build reads',
    '<a href="linux-source.tar.xz">linux-source.tar.xz</a>: der Kernel-Quellcode, den der Build liest',
  ],
  archiveMusl: [
    '<a href="musl-source.tar.xz">musl-source.tar.xz</a>: musl libc',
    '<a href="musl-source.tar.xz">musl-source.tar.xz</a>: musl libc',
  ],
  archivePorts: [
    '<a href="ports-source.tar.xz">ports-source.tar.xz</a>: BusyBox recipe',
    '<a href="ports-source.tar.xz">ports-source.tar.xz</a>: BusyBox-Rezept',
  ],
  archiveDoom: [
    '<a href="doomgeneric-source.tar.xz">doomgeneric-source.tar.xz</a>: the Doom engine',
    '<a href="doomgeneric-source.tar.xz">doomgeneric-source.tar.xz</a>: die Doom-Engine',
  ],
  gameData: [
    'The game data has no archive here. Its source is the Freedoom repository, <a href="https://github.com/freedoom/freedoom">github.com/freedoom/freedoom</a>, as <a href="LICENSES.md">LICENSES.md</a> says.',
    'Die Spieldaten haben hier kein Archiv. Ihr Quellcode ist das Freedoom-Repository, <a href="https://github.com/freedoom/freedoom">github.com/freedoom/freedoom</a>, wie <a href="LICENSES.md">LICENSES.md</a> angibt.',
  ],
  trademark: [
    'DOOM is a registered trademark of id Software LLC. This demo has no connection with id Software and holds none of its game data: it plays Freedoom, which is free game data under the <a href="FREEDOOM-COPYING.txt">BSD-3-Clause license</a>.',
    'DOOM ist eine eingetragene Marke der id Software LLC. Diese Demo steht in keiner Verbindung zu id Software und enthält keine ihrer Spieldaten: Sie spielt Freedoom, freie Spieldaten unter der <a href="FREEDOOM-COPYING.txt">BSD-3-Clause-Lizenz</a>.',
  ],
  font: [
    'The pages set their text in Geist, licensed under the <a href="LICENSE-Geist.txt">SIL Open Font License 1.1</a>.',
    'Die Seiten setzen ihren Text in Geist, lizenziert unter der <a href="LICENSE-Geist.txt">SIL Open Font License 1.1</a>.',
  ],
  below: [
    'The text below is <a href="LICENSES.md">LICENSES.md</a>, which lists each part, its license and the changes made.',
    'Der Text unten ist <a href="LICENSES.md">LICENSES.md</a>. Er nennt jeden Teil, seine Lizenz und die Änderungen.',
  ],
  licensesFile: ["LICENSES.md", "LICENSES.md"],
} as const;

localize(table);
linkLanguages();
document.getElementById("licenses")!.innerHTML = LICENSES_HTML;
