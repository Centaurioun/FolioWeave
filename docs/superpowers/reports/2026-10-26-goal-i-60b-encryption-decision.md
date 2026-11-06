# Goal I-60B encryption decision

Date: 2026-10-26
Branch: `goal/i-local-data-protection-2026-10-26`
Base: `f5a8c1d6be2cc90f3acf2dcee4156f183c653e3c`

## Data and threat model

FolioWeave is currently a loopback, single-user workstation application. Its supported backup covers editorial project content, source document bytes, generated artifacts, and native job evidence. Those files may contain unpublished material. The chosen threat is loss or theft of a powered-off workstation or removable backup medium. The policy does not claim to protect content from the logged-in user, malware running as that user, privileged users, or an unlocked machine.

The backup code has no application encryption format or key-management interface. The backup CLI copies plaintext bytes into owner-only files and directories. SHA-256 detects accidental changes relative to stored manifests; it does not encrypt or authenticate the manifest itself.

## Options and decision

| Approach | Assessment |
| --- | --- |
| FileVault and encrypted backup volumes | Selected for this deployment. It protects primary storage and portable media at the volume boundary without changing the application data format. The operator must independently verify both volumes. |
| Application-managed encryption | Not implemented. A portable encrypted bundle would need authenticated encryption, format versioning, restore UX, migration and recovery/key-loss behavior. No existing key service or encryption format is available; adding one now would increase recovery risk. Revisit if backups must leave encrypted volumes or the threat model includes an unlocked local account. |
| OS Keychain-backed keys | Not implemented. Apple documents Keychain as encrypted storage for small secrets and cryptographic keys. FolioWeave has no Keychain integration, and a machine-local key would need an explicit cross-device restore and recovery design. |

The FileVault choice is a **host and media operating policy**, not encryption implemented by FolioWeave. Apple states that Apple silicon and T2 Macs encrypt data automatically and that FileVault adds authentication before access to the startup disk. That status must still be checked on the actual Mac in System Settings → Privacy & Security → FileVault. Apple also warns that an unencrypted external backup disk can be read by anyone who obtains it and explains how to encrypt backup disks. FolioWeave cannot query or enforce destination-volume encryption.

Official Apple references:

- [Protect data on your Mac with FileVault](https://support.apple.com/en-gb/guide/mac-help/mh11785/27/mac/27)
- [Keep your Time Machine backup disk secure](https://support.apple.com/guide/mac-help/keep-your-time-machine-backup-disk-secure-mh21241/mac)
- [Keychain Services](https://developer.apple.com/documentation/security/keychain-services)

## Changes and tests

- The backup CLI now includes `applicationEncryptionAtRest: "not-implemented"` in its JSON result for both backup and restore operations.
- The security policy compares the three options, states the selected threat model and residual risks, and instructs operators to verify FileVault and the destination volume.
- Added a synthetic temporary-store test that executes the CLI and checks its status field and the documented policy. No credentials, private editorial material, or backup keys are used.
- Ciphertext, missing-key and key-handling failure tests are **not applicable**: this implementation creates no encryption key or ciphertext. Existing I-60A tests cover payload corruption and failed/incomplete restore behavior.

## Six-cycle refinement record

1. Identified the supported data classes and current loopback single-user deployment boundary from the server and backup implementation.
2. Compared volume encryption, application encryption, and Keychain-managed keys against device-loss and portable-backup risks.
3. Selected volume encryption because it protects the complete primary data root and encrypted media without introducing app key/recovery states.
4. Rejected the assumption that FileVault guidance means FolioWeave encrypts data; made the distinction explicit in docs and CLI output.
5. Wrote a policy test first and observed it fail because the CLI had no encryption status field; added the field and policy, then confirmed the test passed.
6. Reviewed the source tree for encryption/key integration, verified no key or dependency was introduced, and recorded residual risks and tests that do not apply.

## Verification

- `./node_modules/.bin/tsx --test tests/local-data-protection-policy.test.ts` — 1 passed.
- The test launches only the local CLI against a disposable workspace seeded from synthetic fixtures.
- `git diff --check` — passed.

## Explicit status

Application-level encryption: **not implemented**. FileVault and encrypted destination volumes are required operator controls for the specified offline/device-loss threat model, but FolioWeave neither enables nor verifies them. Encryption keys are not created, copied, or stored by this task.
