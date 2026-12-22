# Launch posts: /pluvian

Five channel-tailored posts. npm, the VS Code Marketplace, Open VSX (Cursor /
Windsurf / VSCodium) and `erkos.dev/pluvian` are all live; publish the posts once
`@erkos/pluvian@2.5.0` is on npm, since the numbers they quote (rules, resource
types, the dogfood run) are 2.5.0's.

## Publishing notes

| Channel | Submit as | Hashtags | Notes |
| --- | --- | --- | --- |
| Show HN | URL (`https://github.com/erkos-hq/pluvian`) + maker comment | No (HN ignores them and penalizes social copy-paste) | Title is 66 chars (limit: 80). Best window: Tue-Thu, 09:00-11:00 BRT. Stay around 2-3h for comments. |
| r/terraform | Text post | No (use subreddit flair instead) | Day 2 so you can answer both threads cleanly. |
| LinkedIn (PT-BR / EN) | Post + `https://erkos.dev/pluvian` link card (or `demo.gif` as MP4) | Yes (5 focused tags at the bottom) | Preview OG card first at `linkedin.com/post-inspector`. |
| TabNews | Post | No (TabNews does not index hashtags) | Pairs well with Day 1 alongside Show HN. |

---

## 1. Show HN (EN)

**URL:** `https://github.com/erkos-hq/pluvian`

**Title (66 chars):**

```text
Show HN: Pluvian, static governance rules for AI-written Terraform
```

**First comment (maker comment):**

Teams used to govern Terraform by forcing everyone through approved internal modules. Once developers started letting coding agents write `.tf` files directly, that chokepoint disappeared. The generated HCL passes `terraform validate` and `terraform plan` while leaving SSH open to `0.0.0.0/0` or putting an RDS instance in a public subnet.

I open-sourced Pluvian (MIT) to catch those issues on the HCL files before anyone runs a plan. It parses `.tf` statically using HashiCorp's HCL parser compiled to WASM (`@cdktf/hcl2json`), so it runs without cloud credentials, Terraform state, or a binary install. You can run `npx @erkos/pluvian@2 check` in CI (terminal, JSON, or SARIF 2.1.0) or inside a coding agent's loop so the agent fixes violations before opening a PR. There is also a VS Code and Open VSX extension (Cursor, Windsurf, VSCodium) that bundles the same engine and underlines violations on save, with no local Node install needed.

Rules live in `.pluvian/spec.ts`, a constrained TypeScript DSL written so a security architect can review and edit a policy diff without learning Rego:

```ts
rule()
  .resource(AwsResource.SecurityGroup)
  .denyIngress(Port.SSH, Port.RDP)
  .message("SSH and RDP must not be open to the internet")
  .rationale("CIS AWS Foundations Benchmark v1.4, control 5.2");
```

Some controls require walking relationships across resources. Checking whether an EFS mount target sits in a public subnet means following five hops: mount target -> subnet -> route table association -> route table -> internet gateway. Pluvian builds a bidirectional reference graph from the parsed HCL so you can express that as a single rule:

```ts
rule()
  .resource(AwsResource.EfsMountTarget)
  .denyIfReachable(AwsResource.InternetGateway)
  .message("EFS mount targets must not be in a public subnet");
```

Static analysis has real limits: a CIDR passed through an unreferenced variable, a remote module, or a dynamic `for_each` cannot be resolved from source text alone. When Pluvian hits an unresolvable expression, it reports `could not evaluate` (shown as a hint in the editor and counted separately in the CLI) so static gaps stay visible. For checks that depend on resolved state or provider data, OPA or Sentinel still belong downstream.

To keep CI usable, before each release the `coreSecurity` and CIS presets run on 26 public Terraform repos pinned to a commit (`terraform-aws-modules`, `terraform-google-modules`, `Azure/`, `cloudposse`, `aws-ia`). On 2.10.0 that gives 453 violations, and every one was classified: 256 real, 192 on resources the configuration never creates (`count` or `for_each` is zero there, e.g. a module an example turns off; skipping most of those is the next fix), 3 debatable, and 2 false positives. That measures noise, not what the rules miss. It ships with 144 rules across 8 presets (`coreSecurity`, CIS for AWS/Azure/GCP, PCI DSS, SOC 2, NIST 800-53, and `dataProtection`), recognizes 1,106 resource types, and is published to npm with SLSA provenance.

Site: https://erkos.dev/pluvian
Repo: https://github.com/erkos-hq/pluvian
VS Code Marketplace: https://marketplace.visualstudio.com/items?itemName=erkos.pluvian-vscode
Open VSX (Cursor / Windsurf): https://open-vsx.org/extension/erkos/pluvian-vscode

I am curious how other teams are handling agent-written Terraform today. Are you catching policy drift in the editor or agent loop, or only at `terraform plan` in CI? And if you try the rules DSL, tell me where it feels too constrained or too verbose.

---

## 2. r/terraform (EN)

**Title:**

```text
Pluvian: open-source static policy checker for Terraform with multi-hop graph rules (CLI, CI, VS Code / Cursor)
```

**Body:**

When teams enforce standards through internal Terraform modules, most bad defaults never reach a PR. That breaks down once developers let coding agents generate `.tf` files directly. The HCL validates fine and `terraform plan` succeeds, while an S3 bucket misses encryption, a security group opens port 22 to `0.0.0.0/0`, or a mount target ends up in a public subnet.

I open-sourced Pluvian (MIT) to catch those issues directly on the HCL files before anyone runs `terraform plan`. It parses HCL in WASM (`@cdktf/hcl2json`), so it needs no cloud credentials, no state file, and no binary install:

```bash
npx @erkos/pluvian@2 init
npx @erkos/pluvian@2 check
```

The same engine runs in CI (terminal, JSON, or SARIF 2.1.0 for GitHub Code Scanning and GitLab), inside an AI coding agent's loop, and inside a VS Code / Open VSX extension (Cursor, Windsurf, VSCodium). The extension bundles the engine inside the VSIX, underlines violations on save, supports multi-root and nested projects, and has a Quick Fix (`Cmd+.`) for ignore directives.

It sits in the same static HCL layer as Checkov and Trivy/tfsec, complementing plan-time tools like OPA or Sentinel that have access to resolved state and provider data. A few things work differently here:

- Rules live in `.pluvian/spec.ts`, a typed TypeScript DSL written to be readable in a PR diff by security and compliance reviewers who do not write Rego or custom Checkov Python checks:

```ts
rule()
  .resource(AwsResource.SecurityGroup)
  .denyIngress(Port.SSH, Port.RDP)
  .message("SSH and RDP must not be open to the internet")
  .rationale("CIS AWS Foundations Benchmark v1.4, control 5.2");
```

- It includes a dependency graph for multi-hop topology rules (`denyIfReachable`, `denyIfSharedWith`, `denyIfReachableAttr`), covering checks like keeping an EFS mount target out of a public subnet or preventing a shared security group between a public load balancer and a private database:

```ts
rule()
  .resource(AwsResource.EfsMountTarget)
  .denyIfReachable(AwsResource.InternetGateway)
  .message("EFS mount targets must not be in a public subnet");
```

- Unresolvable values (`var`-supplied CIDRs, opaque `for_each`, remote modules) are reported as `could not evaluate` with a separate counter and editor hint, leaving static blind spots explicit alongside `block`, `warn`, and `require_approval`.

It ships with 144 rules across 8 presets (`coreSecurity`, CIS AWS/Azure/GCP, PCI DSS, SOC 2, NIST 800-53, and `dataProtection`), recognizes 1,106 resource types across AWS, Azure, and GCP, and includes example specs for startup, enterprise, and regulated setups in `examples/`. Before each release, the `coreSecurity` and CIS presets run on 26 public Terraform repos pinned to a commit (`terraform-aws-modules`, `terraform-google-modules`, `Azure/`, `cloudposse`, `aws-ia`). On 2.10.0 that gives 453 violations, every one classified: 256 real, 192 on resources the configuration never creates (`count` or `for_each` is zero there, e.g. a module an example turns off), 3 debatable, 2 false positives. That measures noise, not what the rules miss.

Site: https://erkos.dev/pluvian
Repo and 30-second demo: https://github.com/erkos-hq/pluvian
VS Code Marketplace: https://marketplace.visualstudio.com/items?itemName=erkos.pluvian-vscode
Open VSX (Cursor / Windsurf): https://open-vsx.org/extension/erkos/pluvian-vscode

If you run it on one of your repos, I want to hear about any false positives or missing rules for your cloud stack.

---

## 3. LinkedIn (PT-BR)

Durante anos, a forma mais prática de governar Terraform nas empresas foi concentrar os padrões em módulos internos aprovados. O time de plataforma mantinha os módulos, segurança revisava, e os desenvolvedores só consumiam.

Quando desenvolvedores passam a gerar Terraform direto com agentes de IA, esse ponto de controle perde força. O código gerado passa no `terraform validate`, o `terraform plan` roda limpo, e mesmo assim um security group sobe com porta 22 aberta para `0.0.0.0/0` ou um banco vai parar em uma subnet pública. O modelo sabe escrever HCL válido, só não conhece as regras da sua empresa.

Nos últimos meses construí e abri o código do Pluvian (MIT) para atacar esse ponto específico. Ele analisa os arquivos `.tf` estaticamente, sem credenciais de cloud, sem state e sem rodar `terraform plan`, usando o mesmo motor em três lugares: no loop do próprio agente de IA (`npx @erkos/pluvian@2 check`), na pipeline de CI (terminal, JSON ou SARIF) e direto no editor, com extensão publicada no VS Code Marketplace e no Open VSX (Cursor, Windsurf e VSCodium).

As regras ficam em um arquivo TypeScript restrito (`.pluvian/spec.ts`) escrito para parecer política, de forma que o arquiteto de segurança consiga ler e aprovar a regra direto no diff do PR, sem depender de alguém traduzir tudo para Rego. Para controles que atravessam vários recursos, como garantir que um EFS mount target não esteja em uma subnet pública, uma camada de grafo percorre as referências entre subnet, route table e internet gateway.

Quando o motor encontra um valor que não consegue resolver estaticamente (uma variável sem default, um módulo remoto ou um `for_each` dinâmico), ele reporta `could not evaluate` de forma explícita. Em governança, um falso positivo quebra a confiança na pipeline, e um "passou" silencioso esconde uma lacuna real.

O Pluvian já sai com 144 regras em 8 presets (coreSecurity, CIS AWS/Azure/GCP, PCI DSS, SOC 2, NIST 800-53 e proteção de dados) e reconhece 1.106 tipos de recursos nas três clouds. Antes de cada release, os presets coreSecurity e CIS rodam em 26 repositórios públicos de Terraform, fixados em um commit. Na versão 2.10.0 foram 453 violações, todas classificadas: 256 reais, 192 em recursos que a configuração nunca cria (com `count` ou `for_each` zerado, como um módulo desligado num exemplo), 3 discutíveis e 2 falsos positivos. Isso mede ruído, não o que as regras deixam passar.

Ele é o primeiro projeto do erkos, uma linha de ferramentas open source voltada para governança de código escrito por IA. Para testar em um repositório de Terraform, basta rodar `npx @erkos/pluvian@2 init` e depois `npx @erkos/pluvian@2 check`.

Site: https://erkos.dev/pluvian
Código e docs: https://github.com/erkos-hq/pluvian

Se você já está lidando com Terraform gerado por agentes no dia a dia, onde vocês estão pegando esses desvios hoje: no editor, no PR ou só depois do plan?

#Terraform #DevSecOps #PlatformEngineering #CloudSecurity #OpenSource

---

## 4. LinkedIn (EN)

For years, the practical way to govern Terraform inside a company was to funnel engineers through approved internal modules. Platform teams maintained the modules, security reviewed them, and developers passed in variables.

Once engineers let AI coding agents generate `.tf` files directly, that chokepoint stops holding. The output passes `terraform validate` and `terraform plan` cleanly while leaving port 22 open to `0.0.0.0/0` or placing a database in a public subnet. The model knows valid HCL syntax; it does not know your company's security baseline.

I built and open-sourced Pluvian (MIT) for that gap. It parses `.tf` files statically using HashiCorp's HCL parser compiled to WASM, so it runs without cloud credentials, state files, or `terraform plan`. The same engine runs inside an AI agent's loop (`npx @erkos/pluvian@2 check`), in CI with terminal, JSON, or SARIF output, and in your editor through extensions published on the VS Code Marketplace and Open VSX (for Cursor, Windsurf, and VSCodium).

Policy rules live in `.pluvian/spec.ts`, a constrained TypeScript DSL written to read like policy so a security architect can review and approve changes in a PR diff without learning Rego. For controls that span multiple resources, like keeping an EFS mount target out of a public subnet, a dependency graph walks the reference chain across subnets, route tables, and gateways.

When the engine runs into something static analysis cannot resolve, such as a variable with no default, a remote module, or a dynamic `for_each`, it reports `could not evaluate`. False positives break trust in a CI check, and a silent pass hides real blind spots.

Pluvian ships with 144 rules across 8 presets (coreSecurity, CIS for AWS/Azure/GCP, PCI DSS, SOC 2, NIST 800-53, and data protection) and recognizes 1,106 resource types across AWS, Azure, and GCP. Before each release, the coreSecurity and CIS presets run on 26 public Terraform repositories pinned to a commit. On 2.10.0 that gives 453 violations, every one classified: 256 real, 192 on resources the configuration never creates (`count` or `for_each` is zero there, e.g. a module an example turns off), 3 debatable, and 2 false positives. That measures noise, not what the rules miss.

It is the first tool under erkos, an open-source effort around governance for AI-written code. You can try it on any Terraform repo with `npx @erkos/pluvian@2 init` and `npx @erkos/pluvian@2 check`.

Site: https://erkos.dev/pluvian
Repo and docs: https://github.com/erkos-hq/pluvian

If your team is already generating Terraform with agents, where are you catching policy drift today: in the editor, in CI, or at `terraform plan`?

#Terraform #DevSecOps #PlatformEngineering #CloudSecurity #OpenSource

---

## 5. TabNews (PT-BR)

**Título:**

```text
Pluvian: governança estática open source para Terraform escrito por IA (CLI, CI e VS Code/Cursor)
```

**Corpo:**

Quando times adotam agentes de IA para gerar infraestrutura como código, um problema aparece rápido: o modelo escreve `.tf` diretamente, passando por fora dos módulos internos aprovados. O código compila, `terraform validate` passa e `terraform plan` roda sem erro, mas sobe um security group com SSH aberto para `0.0.0.0/0` ou um recurso privado em uma subnet pública.

Abri o código do Pluvian (MIT), um motor de análise estática de HCL que roda o mesmo conjunto de regras no loop do agente de IA, na pipeline de CI e dentro do editor (VS Code, Cursor, Windsurf e VSCodium).

## Como funciona na prática

O parser é o próprio parser de HCL da HashiCorp compilado para WASM (`@cdktf/hcl2json`). Isso permite rodar a verificação direto sobre os arquivos `.tf`, sem credenciais de cloud, sem acesso ao state e sem `terraform plan`:

```bash
npx @erkos/pluvian@2 init
npx @erkos/pluvian@2 check
```

Na pipeline de CI, o comando aceita `--format json` e `--format sarif` (SARIF 2.1.0 para GitHub Code Scanning e GitLab). No editor, a extensão publicada no VS Code Marketplace e no Open VSX empacota o mesmo motor dentro do VSIX (o usuário do editor não precisa ter Node instalado) e marca as violações ao salvar, com Quick Fix (`Cmd+.`) para diretivas de ignore.

Como o motor de CLI, CI e extensão é o mesmo `check()`, o editor e a pipeline sempre chegam ao mesmo veredito.

## Regras em TypeScript que parecem política

Ferramentas como OPA/Rego funcionam muito bem no momento do `terraform plan`, mas na prática quem responde pela política (arquiteto de segurança, compliance) raramente lê ou edita Rego. No Pluvian, as regras ficam em `.pluvian/spec.ts`, usando uma DSL tipada pensada para ser revisada direto no diff de um PR:

```ts
rule()
  .resource(AwsResource.SecurityGroup)
  .denyIngress(Port.SSH, Port.RDP)
  .message("SSH and RDP must not be open to the internet")
  .rationale("CIS AWS Foundations Benchmark v1.4, control 5.2");
```

## Grafo de dependências para regras multi-hop

Regras por recurso ("esse RDS está criptografado?") resolvem boa parte dos controles de CIS, mas controles de topologia exigem cruzar vários recursos. Saber se um EFS mount target está em uma subnet pública exige percorrer cinco saltos: `aws_efs_mount_target` -> `aws_subnet` -> `aws_route_table_association` -> `aws_route_table` -> `aws_internet_gateway`.

O Pluvian monta um grafo bidirecional de referências a partir do HCL parseado (seguindo `var`, `local`, módulos locais e referências inversas), o que permite expressar esse tipo de regra em quatro linhas:

```ts
rule()
  .resource(AwsResource.EfsMountTarget)
  .denyIfReachable(AwsResource.InternetGateway)
  .message("EFS mount targets must not be in a public subnet");
```

## O que acontece quando a análise estática não sabe responder

Análise estática tem limites reais: um CIDR que vem de uma variável sem default, um `for_each` dinâmico ou um módulo remoto não podem ser resolvidos só olhando o texto.

Em vez de chutar um erro ou aprovar em silêncio, o Pluvian separa os resultados em três trilhas: violação (`block`, `warn` ou `require_approval`), aprovado, e `could not evaluate`. No terminal isso aparece com contador próprio e no editor como hint. O Pluvian cobre a camada rápida de código estático; verificações que dependem do plano resolvido continuam fazendo sentido com OPA ou Sentinel mais à frente na pipeline.

## Estado atual

- 144 regras em 8 presets (`coreSecurity`, CIS AWS/Azure/GCP, PCI DSS, SOC 2, NIST 800-53 e `dataProtection`)
- 1.106 tipos de recursos reconhecidos em AWS, Azure e GCP
- Publicado no npm com SLSA provenance
- Antes de cada release, os presets `coreSecurity` e CIS rodam em 26 repositórios públicos de Terraform fixados em um commit (`terraform-aws-modules`, `terraform-google-modules`, `Azure/`, `cloudposse`, `aws-ia`). Na 2.10.0, 453 violações, todas classificadas — 256 reais, 192 em recursos que a configuração nunca cria (com `count` ou `for_each` zerado, como um módulo desligado num exemplo), 3 discutíveis e 2 falsos positivos (isso mede ruído, não o que as regras deixam passar)

O Pluvian é a primeira ferramenta do [erkos](https://erkos.dev), voltado para governança de infraestrutura escrita por IA.

## Links

- Site: https://erkos.dev/pluvian
- GitHub: https://github.com/erkos-hq/pluvian
- npm: https://www.npmjs.com/package/@erkos/pluvian
- VS Code Marketplace: https://marketplace.visualstudio.com/items?itemName=erkos.pluvian-vscode
- Open VSX (Cursor / Windsurf): https://open-vsx.org/extension/erkos/pluvian-vscode

Se alguém rodar em um repositório real de Terraform e achar falso positivo, bug de resolução de módulo ou alguma regra essencial faltando, aceito issues e críticas sem filtro.
