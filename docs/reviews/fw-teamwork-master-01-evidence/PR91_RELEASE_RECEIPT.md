# PR `#91` Release Receipt — `FW-TEAMWORK-MASTER-01`

- **Repository:** `Centaurioun/FolioWeave`
- **Current `main` Head:** [`a3a1bb3d75dbf32798e7550bc889944e0c1cec74`](https://github.com/Centaurioun/FolioWeave/commit/a3a1bb3d75dbf32798e7550bc889944e0c1cec74)
- **Resulting `main` Tree:** `91a00866b74a8f0265732dade8bf1d7161bd2169`
- **Release Method:** Standard history-preserving merge commits (no squash, no rebase)
- **Live Adobe InDesign Status:** **UNTOUCHED** (`FW-1.6.1` remains `NOT_TESTED`)

---

## 1. Released PR Chain on `main`

| PR | Scope | Merge Commit (`main`) | Ordered Parents | Resulting Tree | Post-Merge Hosted CI |
| --- | --- | --- | --- | --- | --- |
| **[`#89`](https://github.com/Centaurioun/FolioWeave/pull/89)** | Wave 1–3 synthetic integration + Co-Owner Ruling 01 (R01–R06) | [`800de9c6a15eef66fdf301427d339859edac4ddb`](https://github.com/Centaurioun/FolioWeave/commit/800de9c6a15eef66fdf301427d339859edac4ddb) | `9888ea27c6b87924d98a30f2cc9e477c3ed92a1d` `f90253ffc26bf670edab30a0d8b662c7b9f79f9e` | `f04d7f92e90317a6953ed320241616ff26715feb` | [`runs/51460317646`](https://github.com/Centaurioun/FolioWeave/actions/runs/51460317646) — **`SUCCESS`** |
| **[`#90`](https://github.com/Centaurioun/FolioWeave/pull/90)** | Sanitized Co-Owner evidence bundle (docs-only) | [`8eb20adb64fba9359141c4bea34a37aecb31488d`](https://github.com/Centaurioun/FolioWeave/commit/8eb20adb64fba9359141c4bea34a37aecb31488d) | `800de9c6a15eef66fdf301427d339859edac4ddb` `9eaaed468c475d1a7cbb9d154da2a1336853f9ea` | `0c1c5533fcd5d945d371f36e827516fbe2e25e65` | [`runs/51460984714`](https://github.com/Centaurioun/FolioWeave/actions/runs/51460984714) — **`SUCCESS`** |
| **[`#91`](https://github.com/Centaurioun/FolioWeave/pull/91)** | Pre-pilot bridge, R07, InDesign 2027 host identity policy, CLI qualification | **[`a3a1bb3d75dbf32798e7550bc889944e0c1cec74`](https://github.com/Centaurioun/FolioWeave/commit/a3a1bb3d75dbf32798e7550bc889944e0c1cec74)** | `8eb20adb64fba9359141c4bea34a37aecb31488d` `f215789355c17e01599cc7ba49c7b4c99d3ab865` | **`91a00866b74a8f0265732dade8bf1d7161bd2169`** | [`runs/51467436021`](https://github.com/Centaurioun/FolioWeave/actions/runs/51467436021) — **`SUCCESS`** |

---

## 2. PR `#91` Exact Verification Record

| Field | Verified Value |
| --- | --- |
| **Expected & Matched PR `#91` Head** | [`f215789355c17e01599cc7ba49c7b4c99d3ab865`](https://github.com/Centaurioun/FolioWeave/commit/f215789355c17e01599cc7ba49c7b4c99d3ab865) (tree `41e03f0b7adff46d820782224beb4fe4fc9f4691`) |
| **Resulting `main` Merge Commit** | [`a3a1bb3d75dbf32798e7550bc889944e0c1cec74`](https://github.com/Centaurioun/FolioWeave/commit/a3a1bb3d75dbf32798e7550bc889944e0c1cec74) |
| **Ordered Parents** | `8eb20adb64fba9359141c4bea34a37aecb31488d` `f215789355c17e01599cc7ba49c7b4c99d3ab865` |
| **Resulting Tree SHA** | `91a00866b74a8f0265732dade8bf1d7161bd2169` |
| **Exact Diff vs `8eb20adb`** | **`8 files changed, 2347 insertions(+), 35 deletions(-)`** |
| **Pre-Merge Hosted CI (`pull_request`, `f215789`)** | [`runs/51465498858`](https://github.com/Centaurioun/FolioWeave/actions/runs/51465498858) — **`SUCCESS`** (`895/895` + `24/24` E2E `54.1s`) |
| **Pre-Merge Hosted CI (`push`, `f215789`)** | [`runs/51465493211`](https://github.com/Centaurioun/FolioWeave/actions/runs/51465493211) — **`SUCCESS`** (`895/895` + `24/24` E2E `54.1s`) |
| **Post-Merge Hosted CI (`main`, `a3a1bb3d`)** | [`runs/51467436021`](https://github.com/Centaurioun/FolioWeave/actions/runs/51467436021) — **`SUCCESS`** (`2m49s`; **`895/895` pass, `0` fail, `0` cancelled, `0` skipped** + **`24/24` E2E `42.7s`**) |
| **Independent Security Critic (R07, InDesign 2027 policy, CLI qualification)** | **`PASS`** |

---

## 3. Explicit Unchanged Limitations

- **`FW-1.6.1` live Adobe InDesign 2027 execution:** **`NOT_TESTED`** (awaiting separate explicit Owner authorization — see [`CONTROLLED-NATIVE-PILOT-AUTHORIZATION-PACKAGE.md`](../../orchestration/runs/FW-H0-RUN-20261223-01/FW-1.6.1/CONTROLLED-NATIVE-PILOT-AUTHORIZATION-PACKAGE.md))
- **Representative publication corpora:** **`NOT_AVAILABLE`**
- **Human editorial quality / effort evaluation:** **`NOT_MEASURED`**
- **Production readiness:** **`NOT_YET_QUALIFIED`**
