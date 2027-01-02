# Android public replay, 2027-01-02

Core `019efbdb80888129a898535a53d92c5c5b6fde14`, Linux x64, free Kaggle CPU notebook with 4 cores. Plans only: no test and no Gradle build ran.

## Result

- **Most Android builds still run everything.** Of 24 public Android repositories, 3 got smaller plans. The other 21 declare something DiffCI does not read yet (see below).
- **No missed test in those 3.** 708 simulated edits should have selected 865 pairs of an edit and a test, and did.
- **Real commits saved little.** Of their last 120 commits, 37 were selective. 8 of those needed no unit test, and the other 29 selected all of them.
- **The replay found two gaps that affected every Gradle and Maven build, and both are fixed.** A deleted source could select no test, and so could a changed build file that a script names.

| Repository | Commit | Build | Unit test files | Device test files |
| --- | --- | --- | --- | --- |
| [lottie-android](https://github.com/airbnb/lottie-android) | `05ea92e903` | Gradle, Android | 24 | 47 |
| [picasso](https://github.com/square/picasso) | `525c524ec9` | Gradle, Android | 22 | 6 |
| [sunflower](https://github.com/android/sunflower) | `2a357a3155` | Gradle, Android | 5 | 17 |
| [gson](https://github.com/google/gson) | `e44a74aa31` | Maven, for the second fix | 143 | 0 |

## Edits

One file at a time was treated as edited: up to about 400 Java and Kotlin files and 100 resources, assets and manifests in each repository. For each edit, every unit test whose imports reach the file, directly or through other files, has to be selected. That list is built from the import lines alone; it uses nothing from Gradle or from DiffCI.

| Repository | Edits | Selective | Test files selected, mean | Pairs of an edit and a test | Missed |
| --- | --- | --- | --- | --- | --- |
| lottie-android | 442 | 442 | 58% | 618 | 0 |
| picasso | 150 | 150 | 40% | 241 | 0 |
| sunflower | 116 | 116 | 83% | 6 | 0 |
| gson | 271 | 271 | 79% | 6,858 | 0 |

No device test was listed as a unit test, and none was selected.

An earlier run reported 7 misses, none of them real. Six were in gson, where helper classes in `src/test` counted as tests although Maven never runs them. One was in picasso, which has two `TestUtils` objects with one name, and unit tests cannot see the one in `src/androidTest`. The check now leaves both kinds out.

## Deletions and build files

| Repository | Deletions | Selected at least what an edit beside it does | Build file edits | Ran everything |
| --- | --- | --- | --- | --- |
| lottie-android | 390 | 390 | 17 | 17 |
| picasso | 87 | 87 | 15 | 15 |
| sunflower | 66 | 66 | 9 | 9 |
| gson | 271 | 271 | 8 | 8 |

## History

The last 40 first-parent commits of each repository, planned from a clean checkout.

| Repository | Selective | No unit test | Some | All | Full |
| --- | --- | --- | --- | --- | --- |
| lottie-android | 19 | 3 | 0 | 16 | 21 |
| picasso | 3 | 2 | 0 | 1 | 37 |
| sunflower | 15 | 3 | 0 | 12 | 25 |
| gson | 25 | 1 | 3 | 21 | 15 |

Selection is by Gradle project or Maven module, and these repositories keep most unit tests in one or two of them, or in projects that depend on the one that changes most. A repository whose tests are spread over many independent projects has more to gain.

Of the 83 Android commits that ran everything, 79 changed the version catalog, `gradle.properties`, the wrapper, another build file or a CI workflow. picasso alone has 24 that changed the version catalog.

## Why 21 repositories never narrowed

A repository can have several causes.

| Cause | Repositories |
| --- | --- |
| A `sourceSets` block | 18 |
| Java or Kotlin files outside the source sets DiffCI knows | 11 |
| A script applied with `apply from` that may change the layout | 9 |
| A project reference outside a plain `dependencies` block | 5 |
| Convention plugins in `buildSrc` or `build-logic` | 2 |

The log kept at most eight causes for each repository, so these are lower bounds. Many of the `sourceSets` blocks only add a literal folder, such as Room's `schemas`, or repeat a default one. Reading those is the most useful next step.

## What it led to

- `5f237f32`: everything in a `com.android.test` project, such as a macrobenchmark, counts as device tests of its target. Before, two such projects made every source change in lottie-android run everything.
- `019efbdb`: in Gradle and Maven builds, a deleted or moved source or resource selects the tests of its project and of the projects that depend on it, and a changed build file always runs everything.

## Limits

- **No test ran.** The edits show that DiffCI selects every test the imports reach. They cannot show a test that depends on a file in another way, such as reflection or a resource it loads by name.
- Imports do not show uses inside one package, so the real number of pairs is higher.
- Resource edits have no expected tests in this check. It only shows that they were planned selectively.
- The 24 repositories are well-known projects picked by hand, not a random sample. For 16 of them, builds with `buildSrc`, `build-logic` or computed settings were left out beforehand, because DiffCI is known to run everything there. In a random sample, fewer than 3 in 24 would likely narrow.
- The 21 repositories were planned with two earlier builds of this support, before the two fixes above. Those fixes do not remove any of the causes listed.
- The replay used Core directly. Everything it tested is in CLI 0.3.113, which was not replayed.

## Reproduction

[The notebook script](2027-01-02-android-replay.py) installs Node, checks out Core at the commit above and prints one `RESULT` line per repository and per commit. It clones the repositories but runs none of their code.
