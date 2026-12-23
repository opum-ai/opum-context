# OKF 0.3 fixture sources

The files in the first table below were placed unchanged from the public
[`open-knowledge-format`](https://github.com/open-knowledge-format/open-knowledge-format)
repository at commit `527e81aff55992be21507e97004286789126f88c`:

- `acme-retail/` is `bundles/acme_retail/` at that commit, without `viz.html`.
- `validate.py` is `skills/okf-generate/scripts/validate.py` at that commit.
- `LICENSE.md` is the repository root `LICENSE.md` at that commit (Apache
  License 2.0). The copyright notice the public repository gives is
  `Copyright 2026 Google LLC`, as carried by the copied Python files; the
  license text itself holds no filled-in copyright line (its appendix keeps
  the placeholder `Copyright [yyyy] [name of copyright owner]`). The
  repository has no `NOTICE` file at that commit.

Every file's SHA-256 is recorded below so a change to a file is visible.
`extension-fields/` is invented for this repository: it is not copied from any
external repository and has no public source.

## Copied files

| Placed file | Public path | SHA-256 |
|---|---|---|
| `LICENSE.md` | `LICENSE.md` | `8c6db340475136df3c1201d458fa5755698eace76e510471ecc9d857d6083dac` |
| `acme-retail/attesters/index.md` | `bundles/acme_retail/attesters/index.md` | `f0cfe692f3026cad2b123a4240eb762109ed205edd13d937ffa4446ca700af5e` |
| `acme-retail/attesters/sql_equality.py` | `bundles/acme_retail/attesters/sql_equality.py` | `ef41f8497de5ea3a4415bebc9222424576bfb56e114b2eacab53256aa86c1955` |
| `acme-retail/computations/gross-margin-period.md` | `bundles/acme_retail/computations/gross-margin-period.md` | `4f8994cc02260b994721cf21428db704ab00cb356dc2a82b8241fe4895cd7ae9` |
| `acme-retail/computations/index.md` | `bundles/acme_retail/computations/index.md` | `35a5fd6695d62d793d0f1ec430f11b82f6845e04e950a4df29e98a0771bdc609` |
| `acme-retail/computations/revenue-ytd.md` | `bundles/acme_retail/computations/revenue-ytd.md` | `453e25fef357f00f9e1aec1d159ad97216b4df888927552b17582c6c3929a370` |
| `acme-retail/index.md` | `bundles/acme_retail/index.md` | `11d2160a19c87dec096aa1c385c3b1afef9e93614cd8f7e4f159a96263101117` |
| `acme-retail/log.md` | `bundles/acme_retail/log.md` | `bdf7f36114884336562c9e1b970bb8c16df193d77f0ea4754274e12d156086b9` |
| `acme-retail/metrics/gross-margin-legacy.md` | `bundles/acme_retail/metrics/gross-margin-legacy.md` | `eb470efe25cdda32641565830d180fb6653231f60340176ae42ed246ab2f146b` |
| `acme-retail/metrics/gross-margin.md` | `bundles/acme_retail/metrics/gross-margin.md` | `6d4554f2666ca1f00fb07d9a94188e32dbd6317d1342214f3b673a9f1bf16c8c` |
| `acme-retail/metrics/index.md` | `bundles/acme_retail/metrics/index.md` | `2c8c23b90486c642b21b5d427cb64275d5804e1634fbfd74a18084844f854959` |
| `acme-retail/metrics/revenue.md` | `bundles/acme_retail/metrics/revenue.md` | `067c1c0f8236a9872b3045413de11ba119759a1c43f562c1c9825aa7189af807` |
| `acme-retail/policies/index.md` | `bundles/acme_retail/policies/index.md` | `6b99c48d9f8d45e6ec4036cc30c66079f96f82579baee3067b72e52ced818949` |
| `acme-retail/policies/margin-standard.md` | `bundles/acme_retail/policies/margin-standard.md` | `fad81a5eabc286913a4d9436c2d36d31bcfb1494659c4110900ec2569bc6e42c` |
| `acme-retail/policies/revenue-recognition.md` | `bundles/acme_retail/policies/revenue-recognition.md` | `7660f72336e41c8af22a5910934d4903e502c9e2c1248409249e5dc5393107f3` |
| `acme-retail/skills/index.md` | `bundles/acme_retail/skills/index.md` | `cd753f631320876fcca592823c32f55813419d00b4a14acf807d75aa8a0855fd` |
| `acme-retail/skills/run-on-bq.md` | `bundles/acme_retail/skills/run-on-bq.md` | `99884fa5cff33a9c0d87d5a9a1364e17eef38444a5037eb0e1ad2b25c937c371` |
| `acme-retail/tables/index.md` | `bundles/acme_retail/tables/index.md` | `f0a8344e59cc7e4e05addd2fc1793fb817369a1f043fd45b59935b08b1c7acb0` |
| `acme-retail/tables/orders.md` | `bundles/acme_retail/tables/orders.md` | `22e281e4249569447bc00eafd5cd2d0921a5c81b842f8f1c44447d33ec7b6b84` |
| `validate.py` | `skills/okf-generate/scripts/validate.py` | `7f92df7d6a2118a5b7e5c388aa97de48f6ad31b942abc9e2fc7d344830661f49` |

## Invented files

| Invented file | SHA-256 |
|---|---|
| `extension-fields/index.md` | `0143065fc1edca0f34863a54620114f1c3e3b94335a9f0b936fb79f1b300c2d9` |
| `extension-fields/notes/harvest-log.md` | `e81675286d62534686642b43738b3181ca3d3f915dc5e1e8e02f264d8c59d400` |
| `extension-fields/notes/hive-overview.md` | `f8b42c4291b0d55fdae6f53124847dc2affc724381a2ebfc44c26eb0796575ab` |
| `extension-fields/notes/index.md` | `35f1430ed841903def4b68068a92ea7f1e4b7143d427fc7055e1ba13e19fb7de` |
| `extension-fields/notes/varroa-checks.md` | `f7dbeca27179d5a3796fde358fc31639b1eda6d32acc8d220c0dad13349b376e` |
| `extension-fields/notes/winter-feeding.md` | `dac14cdb1caad6f1cb3187b437e9404bb8a185c080f637e48fb9777eebc7603d` |
