# Java Runtime

Hafa Code's Java mode is a browser practice environment for learning the Java
concepts that transfer well to Salesforce Apex: classes, methods, types,
collections, conditionals, loops, exceptions, and object-oriented design. It is
generic Java tooling. It does not contain Bank of Guam code, Salesforce org
metadata, customer data, internal workflows, or employer-specific exercises.

## What works

- Java 8 source in `Main.java`
- Additional `.java` helper files in the default package
- `javac` compiler errors and warnings in the output panel
- stdout and stderr streaming
- line-oriented `System.in`, including common `Scanner` exercises
- explicit loading, running, waiting-for-input, success, error, and timeout states
- Stop by terminating the isolated worker
- local projects, import/export/share snapshots, and signed-in cloud persistence

## First-run behavior

The Java worker lazy-loads CheerpJ 4.3 and an 18 MB Java 8 compiler. The first
run can therefore take noticeably longer and transfer tens of megabytes. Later
runs in the same warm worker skip runtime setup, and the browser keeps the
compiler for later visits.

If CheerpJ or the compiler cannot be loaded, or the compiler file does not match
its recorded size and SHA-256, the output panel says "Java couldn’t load. Your code is safe." and
its button becomes Try again, which starts a new worker. The technical reason is
in the browser console.

## The compiler

`web/vendor/openjdk-8/tools.jar` is `javac` from an official OpenJDK 8 build,
Eclipse Temurin `jdk8u514-b01`, committed unmodified. `release.json` beside it
records the download address, the SHA-256 of the archive and of the file, and the
matching source release. A unit test and the production build both check the
file. Nothing is downloaded for it at build time.

The page downloads it and hands it to the Java worker, because learner code runs
in that worker and its security policy allows no request to this site. The page
checks the size and SHA-256 every time, and saves the file in its own cache only
after that check passes, because Safari keeps no file this big in its ordinary
cache. A damaged download is never saved, so Try again asks the server. The
service worker leaves the file alone.

Its license, notices and source links are published at `/licenses/java/`, linked
from the footer. A release in this repository keeps a copy of the source archive.

Hafa Code used to fetch this file from Leaning Technologies' JavaFiddle site. On
December 30, 2026 that address was found redirecting to a web page, and Java no
longer ran for anyone.

To update it, download the new Temurin 8 JDK archive for Linux x64, check the
archive's published SHA-256, replace `tools.jar` and the files in
`web/public/licenses/java/` from it, publish the matching source archive as a
release here, update `release.json`, the license page and
`THIRD_PARTY_NOTICES.md`, and run the check below.

## Checking real Java

`node scripts/check-java.mjs <site address>` (in `web/`) opens the site in Chrome
and WebKit and runs real programs: hello world, a second class file, `Scanner`
input, a compile error, a runtime exception, and Stop on an endless loop, each
first fresh and then again. CI does not run it, because CheerpJ comes from its
maker's server.

Java source and input stay in the browser runner. When cloud save is enabled,
the existing project-sync feature can store source files in Hafa's Rails API,
but Rails never executes them.

## Deliberate first-release limits

- Java 8 rather than a newer JDK
- no `package` declarations
- no Maven or Gradle
- no third-party JARs or package installation
- no Swing, JavaFX, applets, or other desktop UI
- no general-purpose shell
- no arbitrary network access from student code
- up to 50 Java files, exactly 2,000,000 bytes of source, and 256 KiB of output per run

These limits keep the experience understandable, mobile-tolerant, and safer
than adding a remote container service. Apex-specific syntax and curriculum can
come later as a separate product decision; Java coding support does not depend
on that curriculum work.

## Runtime and licensing boundary

The compiler is OpenJDK, under GPL version 2 with the Classpath Exception; see
`THIRD_PARTY_NOTICES.md`.

CheerpJ is loaded from Leaning Technologies' hosted runtime rather than being
self-hosted or redistributed by Hafa Code. The integration includes visible
attribution. Before Hafa Code is used as an operational tool by a company,
school, public body, or other organization, the owner must confirm that the
deployment fits CheerpJ's current Community License or obtain the appropriate
commercial agreement. See <https://cheerpj.com/docs/licensing>.
