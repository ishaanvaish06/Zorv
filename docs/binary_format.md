# Binary format header

Snapshots and deltas start with an 8 byte header. All multi byte fields use little endian order.

| Offset | Size | Field |
| --- | --- | --- |
| 0 | 1 | Magic byte Z |
| 1 | 1 | Kind byte S for snapshot or D for delta |
| 2 | 1 | Format version |
| 3 | 1 | Minimum reader version |
| 4 | 2 | Flags |
| 6 | 2 | Header length |

Current snapshots use version 2 with minimum reader version 2. Current deltas use version 1 with minimum reader version 1. Readers reject a payload when the minimum reader version is newer than the reader supports. Readers skip bytes between the fixed header and the header length so future versions can add header fields. Unknown flag bits are ignored.

Legacy snapshots with the three byte Z S version 1 prefix still load. Legacy deltas without the Z D header still load through the existing delta container check.
