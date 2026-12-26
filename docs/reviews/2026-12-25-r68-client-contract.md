# R68: version-specific Codex contract

Scope: static and synthetic only. No real app-server invocation, model turn,
credential access or profile change. R67 attempt reservations remain consumed.

## Provenance and limits

The installed Codex reports 0.180.0-alpha.5.1 and its binary SHA-256 is
`f1216cc853fff4bb8a82febef6aa2b6f5569741df1d35fd69c778127b9e1e268`.
The retained R66 generated schema inventory was produced with synthetic
home/config directories per the R66 client-contract report. The current
file hashes below were independently recomputed; the retained generation
receipt is not cryptographic proof of the generator. No matching producer
source checkout was established, so producer ordering and runtime behavior
remain unverified.

| Generated file | SHA-256 |
| --- | --- |
| ts/ServerNotification.ts | 9a287c93b6c4a5be09623c936ead8a36fa0cb787256172517befc6cd735f6a68 |
| ts/v2/RemoteControlStatusChangedNotification.ts | 5f58e9f5917974226302300c9e03865b49989efc713091acf69cb58a4f2dae7a |
| ts/v2/RemoteControlConnectionStatus.ts | 2f1628e07ecb5c0e3bdf5f00b2daf593c5355097054dc3b9cf71958a61abfbed |
| schema/v2/RemoteControlStatusChangedNotification.json | 56aa1d58294238557cd8b16199909c2c157a7542b9259ef2deddf40fe4c02c91 |
| ts/v2/ConfigReadParams.ts | e07ca37b22e51efcf450d6841f22590d072fa5eecfea0941d5f50db9ad62d5ac |
| schema/v2/ConfigReadParams.json | e899813af9aeda69c9036c6204d4e6ffc0506f88ca9b5fd94342a3f4a452d8e6 |
| ts/v2/ConfigReadResponse.ts | 9efa2d02c6ccb42cf509010727c9d27b4ac3783ac8b47e41f92eb6556848cb15 |
| schema/v2/ConfigReadResponse.json | c74f191b00bf563687a4c579200727118937521767aff6dba180e68d03a50db1 |

JSON Schema draft 07 requires status, serverName and installationId;
environmentId is optional and nullable. Generated TS requires the nullable
field. The JSON schema has no additionalProperties restriction and no string
length constraints. Status is disabled, connecting, connected or errored.
The probe uses JSON shape first, then explicitly requires disabled, a null
environmentId, bounded nonempty identity strings and no extra fields.
Identity values are discarded; diagnostics contain only fixed classifications,
allowlisted field names and a capped count of unknown fields. A valid message
does not establish isolation or authorization.

Config/read accepts includeLayers, excludeOrigins and cwd. It reads
configuration; none of these is a remote-control disable switch. The
version-matched Config type does not establish a supported remote-control
setting. An unpinned local config schema mentions features.remote_control,
but its generation provenance is unknown and it is not used. No setting is
introduced speculatively. Configuration declaration, effective configuration,
notification state, actual network capability and authorization are distinct.
The existing sandbox canaries and isolated process gates remain necessary.
