# RA2Web 冷酷 AI 实战评测与诊断指南

本文档面向参与内置 AI（`ts-redalert2/src/game/ai/thirdpartbot/builtIn/`）迭代的开发者与编码 Agent（如 Kimi 等），汇总了仓库真实引擎评测方法、标准地图矩阵、模拟特化流派池、多核并发提速方式，以及牛车/重工/坦克等核心遥测指标的提取规范。

---

## 一、核心评测原则与红线（必读）

1. **100% 真实引擎无头推演（No Mock / No Cheat）**
   - 评测入口为 `ts-redalert2/e2e/ai-benchmark.ts`（`package.json` 中对应 `bun run test:ai`）。
   - 对局通过 `GameFactory` 与 `Game.update()` 按 **15 ticks = 1 游戏秒** 逐帧运行，完整执行原版 `rules.ini` 物理寻路、采矿卸矿、生产扣费、武器伤害与胜负判定，仅省略浏览器渲染与音频。
   - **战争迷雾全开且无数值作弊**：双方引擎底层难度固定为 `AiDifficulty.Normal`（无造价折扣、无采矿倍率、无攻防加成），初始资金 `$10,000`、初始带兵 `0`（仅 1 辆基地车 `MCV`）、`shortGame: true`、`crates: false`。`--candidate-profile` 与 `--baseline-profile` 仅切换 AI 决策大脑。
   - **确定性要求**：AI 代码严禁使用 `Math.random()` 或系统时钟（`Date.now()` / `performance.now()`），随机数必须调用 `game.generateRandom()`，排序须带稳定 tie-breaker（如 `a.id - b.id`）。

2. **双向镜像换边消除出生点偏差（Paired Swap）**
   - 同一组 `(map, seed, candidateCountry:baselineCountry)` 默认必须跑 **正反 2 局**：
     - `swapped = false`（A 局）：候选在出生点 1、先执行 tick 更新；
     - `swapped = true`（B 局）：相同随机种子，**双方互换出生点 + 互换玩家槽位与 tick 更新顺序**。
   - **注意**：无论 `swapped` 为 `true` 还是 `false`，输出报告中的所有双人统计数组（如 `players[0, 1]`、`damageDealt[0, 1]`）**永远保持 `[candidate, baseline]` 顺序**，无需手动翻转下标。

3. **胜负与超时统计口径**
   - `candidate-win` / `baseline-win`：由引擎真实击败条件产生。
   - `draw`：达到 `--max-ticks` 上限未分胜负（`18000` = 20 分钟，`27000` = 30 分钟），**严格记为平局，不得按剩余资产折算为胜利**。
   - `error`：运行期异常或非法指令（如越界坐标），**必须保持 `0` 错误**。

4. **高效迭代纪律（避免盲目跑长局浪费时间与算力）**
   - **先跑单测门禁（~15 秒），再跑实战对局**：每次修改代码后，先跑第 0 层单测与 `tsc`，确认零报错后再启动引擎对局。
   - **先小样筛查，后全量终审**：验证新想法先跑 `8 ~ 16` 场代表局（约 2 分钟）；确认净胜且经济/出坦无退化后，再跑 `64` 场全矩阵终审。
   - **反过拟合**：若对某流派已是 `7W - 1L` 等大优战绩，不要针对单局种子去死抠微观阈值，应聚焦普遍性的宏观/战术机制问题。

---

## 二、前置环境与国家内部代号（避坑必看）

### 1. 资源与目录准备
```bash
mkdir -p /tmp/opencode
cd ts-redalert2

# 若本地尚未生成 ../.cache/ai-resources/cdn（需包含 maps/ 与 game-res/v2/）：
bun run prepare:bundled
# 或从游戏资源目录生成：
# bun deploy/prepare-resources.ts /path/to/game-files ../.cache/ai-resources/cdn
```

### 2. 国家（阵营）内部代号对照表
> **常见踩坑警告**：`rules.ini` 中的韩国**不是** `Korea`，伊拉克**不是** `Iraq`！传错名称会导致对局直接返回 `result: "error"`。

| 阵营归属 | 中文名 | 引擎内部合法代号 (`--matchups` 必填此列) | 特色单位/建筑 |
| :--- | :--- | :--- | :--- |
| **盟军 (Allied)** | 美国 | `Americans` | 空指部免费伞兵 (`PDPLANE`) |
| **盟军 (Allied)** | **韩国** | **`Alliance`** | 黑鹰战机 (`BEAG`) |
| **盟军 (Allied)** | 法国 | `French` | 巨炮 (`GTGCAN`) |
| **盟军 (Allied)** | 德国 | `Germans` | 坦克杀手 (`TNKD`) |
| **盟军 (Allied)** | 英国 | `British` | 狙击手 (`SNIPE`，可进 `FV` 变狙击步兵车) |
| **苏军 (Soviet)** | 苏俄 | `Russians` | 磁能坦克 (`TTNK`) |
| **苏军 (Soviet)** | **伊拉克** | **`Arabs`** | 辐射工兵 (`DESO`) |
| **苏军 (Soviet)** | 利比亚 | `Lybians` | 自爆卡车 (`DTRUCK`) |
| **苏军 (Soviet)** | 古巴 | `Confederation` | 恐怖分子 (`TERROR`) |

---

## 三、四层标准评测流程与命令

### 第 0 层：快速单测与字面量预算门禁（每次改完必跑，~15s）

部分核心决策文件（如 `campaignPlan.ts`、`queueController.ts`、`fieldArmyMission.ts` 等，清单见 `e2e/league/p4/literal-budget.json`）受 **策略字面量数量守卫** 约束：除 `0, 1, 2` 外，不能随意往这些文件里堆砌裸数字常量（复杂辅助函数可抽到 `brutalEconomyBoost.ts` 或读取 `strategy/params.ts`）。

```bash
cd ts-redalert2
bun test src/test/ai/StrategyLiterals.test.ts \
         src/test/ai/ObservedUnitConsumers.test.ts \
         src/test/ai/BrutalCampaignPlan.test.ts \
         src/test/ai/FieldArmyRecovery.test.ts \
         src/test/ai/MinerEscort.test.ts \
         src/test/ai/SuperBrutalUpgrades.test.ts && \
bun run typecheck:entry && bun run typecheck:server
```

上线/提交前跑全量单测与构建：
```bash
mkdir -p /tmp/opencode && bun test && bun run build
```

---

### 第 1 层：基础命令行对战（`ai-benchmark.ts`，适合单图快速复现）

`--baseline-ref` 支持任意历史 Git Commit 或 Tag（通过 `e2e/ai-baseline.ts` 自动拉取快照并隔离编译）；`--candidate-ref` 可填 `working-tree`（当前未提交工作区）或指定 Commit。

```bash
cd ts-redalert2

# 1) 验证对 normal AI 的基本压制力（2张图 × 2对阵 × 正反换边 = 8局）
bun run test:ai \
  --candidate-ref working-tree \
  --baseline-ref HEAD \
  --candidate-profile brutal \
  --baseline-profile normal \
  --map mp08t2,tn04t2 \
  --seeds 701 \
  --matchups Americans:Americans,Russians:Russians \
  --max-ticks 21000 \
  --out /tmp/opencode/smoke-vs-normal.json

# 2) 单局深度排障：加上 --unit-details 输出每帧采样单位坐标与底层任务名
bun run test:ai \
  --candidate-ref working-tree \
  --baseline-ref 796bfc1 \
  --candidate-profile brutal \
  --baseline-profile brutal \
  --map mp08t2 \
  --seeds 701 \
  --matchups Russians:Russians \
  --max-ticks 24000 \
  --sample-ticks 600 \
  --unit-details \
  --out /tmp/opencode/debug-single.json
```

---

### 第 2 层：`Arena64` 八图全对称主干评测（64 场标准矩阵）

用于衡量候选版本相对主干基线（如当前 `origin/master` 最新提交）的真实综合实力。

#### 1. 标准 8 张代表性地图（覆盖不同大小、贫富矿、地形）
| 地图代号 | 固定种子 | 地图规模与核心考察点 |
| :--- | :---: | :--- |
| `mp08t2` | `701` | **2人超小短兵相接图**：抗快攻、单重工前期拼坦微操、应急地堡格挡 |
| `tn04t2` | `708` | **2人锦标赛快攻图**：双牛开局节奏、中场凹弧接战与防鞭尸集火 |
| `tn01t2` | `716` | **2人锦标赛对攻图**：普通矿拉扯、矿车护航回救、残血老兵回修 |
| `mp29u2` | `731` | **2人城市巷战图**：狭窄路口防卡死、建筑拐角视野与重工防偷 |
| `mp31s2` | `739` | **2人中大宝石富矿图**：宝石优先抢采、造矿场换牛冲 6～8 牛与 3～4 重工 |
| `mp01t4` | `712` | **4人富矿双油井大图**：远端中立油井抢占、360° 侦察、多线牵制与后期高科 |
| `mp12s4` | `714` | **4人标准多点位图**：长距离行军队列凝聚力、防空车/履带车甩尾偷家 |
| `mp05t4` | `723` | **4人贫矿快节奏图**：主矿采空后的分矿转移（`ResourceTransition` / 基地车转移） |

#### 2. 完全对称 4 组对阵
每张图固定跑以下 4 组对阵 × 正反换位（`swapped: false / true`）= **每图 8 场 × 8 图 = 64 场**（双方各执 32 场盟军、32 场苏军，彻底消除阵营克制偏置）：
- `Americans:Americans`（盟军内战，16 场）
- `Russians:Russians`（苏军内战，16 场）
- `Americans:Russians`（我盟打敌苏，16 场）
- `Russians:Americans`（我苏打敌盟，16 场）

> **多核并发关键技巧**：不要直接同时起 64 个 `ai-benchmark.ts` 进程去拉同一个未缓存的 `--baseline-ref`，否则 64 个进程同时跑 `git` 提取快照会抢锁变慢。正确做法是**先在父进程调用一次 `await loadBaselineBot(baselineRef)` 预热 `.cache/ai-baselines/<commit>/`**，再并发派发子进程。

---

### 第 3 层：9 类模拟特化对手池评测（`e2e/league/league.json` 陪练 & 找茬池）

仓库在 Git Tag `league/*` 中冻结了一批专门模拟各种极端人类/脚本偏科套路的对手（详见 `ts-redalert2/e2e/league/league.json` 与 `docs/ai-league/README.md`），用来检验 AI 是否会被单一套路偷鸡打穿：

| Git Tag (`--baseline-ref`) | 流派代号 | 模拟对手行为特征 | 重点检验我方能力 |
| :--- | :--- | :--- | :--- |
| `league/x-rush-01` | `rush` | 极限单矿/低农速攻压家 | 侦察预警、应急地堡顶前抗伤、家里集结防逐个添油 |
| `league/x-harass-01` | `harass` | 持续绕后切矿车骚扰 | `MinerDefence` / `MinerEscort` 护矿与残血矿车回坞 |
| `league/x-engineer-01` | `engineer` | 高频快车工程师偷主基地/重工 | 重工防偷路障、警犬巡逻圈、优先集火敌方运输车/工程师 |
| `league/x-infantry-01` | `infantry` | 暴步兵海平推 | 坦克果断碾压步兵群、警犬对咬、履带车/狙击/辐射克制 |
| `league/x-crawl-01` | `crawl` | 建筑延伸拍防御塔铁桶推进 | `siege_tech_vs_turtle` 禁撞塔送死、转光棱/V3/铁幕破阵 |
| `league/x-mixed-01` | `mixed` | 多兵种合成混编推进 | 精确 STK 集火、反拉扯、优势期总攻号角合流 |
| `league/x-airguard-01` | `airguard` | 空军火箭飞行兵持续压制 | 动态补 `FV`/`HTK`/防空炮、分兵编队强制配防空护卫 |
| `league/x-rearm-01` | `rearm` *(找茬者)* | 战机轰炸后飞回迷雾机场补弹循环 | 战机退入迷雾装弹期间的防空威胁记忆（防拆/断防空） |
| `league/x-idle-01` | `idle` | 被动裸贪经济假人 | `rush_punish_greed` 确认敌无坦克后速推 + 自身多牛多厂上限 |
| `league/c10` | `champion` | 历史联赛第 10 轮冠军基线 | 历史版本回归校验 |

单跑某一个模拟对手示例：
```bash
cd ts-redalert2
bun run test:ai \
  --candidate-ref working-tree \
  --baseline-ref league/x-rearm-01 \
  --candidate-profile brutal \
  --baseline-profile brutal \
  --map mp08t2,tn04t2,mp12s4 \
  --seeds 701 \
  --matchups Russians:Americans,Americans:Americans \
  --max-ticks 24000 \
  --out /tmp/opencode/vs-rearm.json
```

---

## 四、多核并行评测脚本模板（放到 `/tmp/opencode/` 运行，勿提交入库）

在多核服务器上，可将以下脚本保存至 `/tmp/opencode/parallel-eval.ts`，支持一键跑 `ablation16`（16 场快速验证）或 `arena64`（64 场主干终审）：

```ts
// /tmp/opencode/parallel-eval.ts
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadBaselineBot } from "/data00/home/lingchen.judy/self/ra2web/ts-redalert2/e2e/ai-baseline.ts";

const projectRoot = "/data00/home/lingchen.judy/self/ra2web/ts-redalert2";
const mode = process.argv[2] || "ablation16"; // "ablation16" | "arena64"
const baselineRef = process.argv[3] || "HEAD";
const maxTicks = process.argv[4] || (mode === "arena64" ? "27000" : "21000");
const baselineProfile = process.argv[5] || "brutal";
const outDir = `/tmp/opencode/eval-${mode}-${baselineProfile}`;

rmSync(outDir, { recursive: true, force: true });
mkdirSync(`${outDir}/jobs`, { recursive: true });

// 1. 主进程预热一次历史基线，避免并发子进程争抢 git 锁
const warmed = await loadBaselineBot(baselineRef);
const cachedUrl = pathToFileURL(join(projectRoot, ".cache", "ai-baselines", warmed.commit, "BuiltInBotAdapter.ts")).href;

const runnerPath = `${outDir}/runner.ts`;
const benchSrc = readFileSync(join(projectRoot, "e2e/ai-benchmark.ts"), "utf8")
  .replaceAll("'../", `'${projectRoot}/`)
  .replaceAll("'./", `'${projectRoot}/e2e/`)
  .replace("const projectRoot = fileURLToPath(new URL('../', import.meta.url));", `const projectRoot = ${JSON.stringify(projectRoot + "/")};`)
  .replace("'no-swap': { type: 'boolean', default: false },", "'no-swap': { type: 'boolean', default: false },\n    'only-swapped': { type: 'boolean', default: false },")
  .replace("args['no-swap'] ? [false] : [false, true]", "args['only-swapped'] ? [true] : (args['no-swap'] ? [false] : [false, true])")
  .replace("await loadBaselineBot(args['baseline-ref']!)", `{ BotAdapter: (await import(${JSON.stringify(cachedUrl)})).BuiltInBotAdapter, commit: ${JSON.stringify(warmed.commit)} }`);
writeFileSync(runnerPath, benchSrc);

const ARENA64_MAPS: Array<[string, string]> = [
  ["mp08t2", "701"], ["tn04t2", "708"], ["mp01t4", "712"], ["mp12s4", "714"],
  ["tn01t2", "716"], ["mp05t4", "723"], ["mp29u2", "731"], ["mp31s2", "739"],
];
const MATCHUPS: Array<[string, string]> = [
  ["Americans", "Americans"], ["Russians", "Russians"],
  ["Americans", "Russians"], ["Russians", "Americans"],
];

const specs = mode === "arena64"
  ? ARENA64_MAPS.flatMap(([map, seed]) => MATCHUPS.map(([candC, baseC]) => ({ map, seed, candC, baseC })))
  : [
      { map: "mp08t2", seed: "701", candC: "Russians", baseC: "Russians" },
      { map: "mp08t2", seed: "701", candC: "Americans", baseC: "Americans" },
      { map: "tn04t2", seed: "708", candC: "Americans", baseC: "Russians" },
      { map: "tn04t2", seed: "708", candC: "Russians", baseC: "Americans" },
      { map: "mp01t4", seed: "712", candC: "Americans", baseC: "Americans" },
      { map: "mp01t4", seed: "712", candC: "Russians", baseC: "Russians" },
      { map: "mp12s4", seed: "714", candC: "Americans", baseC: "Russians" },
      { map: "mp31s2", seed: "739", candC: "Russians", baseC: "Russians" },
    ];

const tasks = specs.flatMap((s, i) => [false, true].map((swapped) => ({
  ...s, swapped, id: `${String(i).padStart(2, "0")}_${swapped ? "B" : "A"}_${s.map}_${s.candC}-${s.baseC}_s${s.seed}`,
})));

await Promise.all(tasks.map(async (t) => {
  const proc = Bun.spawn([
    process.execPath, "--tsconfig-override", join(projectRoot, "tsconfig.json"), runnerPath,
    "--candidate-ref", "working-tree", "--baseline-ref", baselineRef,
    "--candidate-profile", "brutal", "--baseline-profile", baselineProfile,
    "--map", t.map, "--seeds", t.seed, "--matchups", `${t.candC}:${t.baseC}`,
    t.swapped ? "--only-swapped" : "--no-swap",
    "--max-ticks", maxTicks, "--sample-ticks", "900",
    "--out", `${outDir}/jobs/${t.id}.json`,
  ], { cwd: projectRoot, stdout: "ignore", stderr: "pipe" });
  await proc.exited;
}));
console.log(`Done: ${tasks.length} games saved to ${outDir}/jobs`);
```

执行方式：
```bash
cd ts-redalert2
# 16 场快速消融验证（~3 分钟）
bun --tsconfig-override tsconfig.json /tmp/opencode/parallel-eval.ts ablation16 HEAD 21000 brutal
# 64 场完整八图对称终审（~8 分钟）
bun --tsconfig-override tsconfig.json /tmp/opencode/parallel-eval.ts arena64 HEAD 27000 brutal
```

---

## 五、如何从评测 JSON 读取牛车、重工、坦克等核心指标

每份对局报告 JSON 的 `matches[0]` 结构如下（数组下标 `[0]` 恒为 `candidate` 新版，`[1]` 恒为 `baseline` 基线）：

1. **胜负与结局**：
   - `m.result`: `"candidate-win" | "baseline-win" | "draw" | "error"`
   - `m.ticks`: 结束帧数（除以 `900` 即为游戏分钟数）
2. **分时快照曲线（`m.samples[]`）**：
   - **当前牛车（矿车）数**：`s.players[0].harvesters`
   - **当前重工数**：`(s.players[0].counts.GAWEAP ?? 0) + (s.players[0].counts.NAWEAP ?? 0)`
   - **当前矿场数**：`(s.players[0].counts.GAREFN ?? 0) + (s.players[0].counts.NAREFN ?? 0)`
   - **在场同屏核心坦克数**：`MTNK`（灰熊）+ `HTNK`（犀牛）+ `SREF`（光棱）+ `MGTK`（幻影）+ `APOC`（天启）+ `TTNK`（磁能）+ `TNKD`（坦杀）
   - **累计入账与手头余钱**：`s.players[0].creditsReceived` / `s.players[0].credits`
   - **当前活跃任务与兵力分配**：`s.players[0].missions`（排查是否分兵过多或主力发呆）
   - **当前队列进度**：`s.players[0].queues`（`type: 0` 建筑、`1` 防御、`2` 步兵、`3` 战车）
3. **整局累计真实出厂坦克数 & 运营健康度（`m.telemetry`）**：
   - **某兵种整局累计出厂总数**：`m.telemetry.specialty.production[0][unitName]?.factoryProducedTicks?.length ?? 0`
   - **生产取消次数（队列震荡指标，越低越好）**：`m.telemetry.productionCancellations[0]`
   - **总伤害 / 战损价值**：`m.telemetry.damageDealt[0]` / `m.telemetry.lostValue[0]`
   - **资金断流帧数（`<$100`）**：`m.telemetry.lowCreditTicks[0]`

### 一键汇总统计命令（直接读取落盘 JSON 目录）

跑完对局后，直接用下面这段只读单行脚本即可秒级打印 **胜负、牛车峰值、重工峰值、累计造坦量、同屏峰值坦克与总经济**（不消耗对局时间）：

```bash
bun -e '
import { readdirSync, readFileSync } from "node:fs";
const dir = process.argv[1] || "/tmp/opencode/eval-arena64-brutal/jobs";
const CORE = ["HTNK", "MTNK", "SREF", "MGTK", "APOC", "TTNK", "TNKD"];
const SUP = ["FV", "HTK", "DRON", "V3"];
let w=0, l=0, d=0, e=0, cPM=0, bPM=0, cMaxM=0, cPW=0, bPW=0, cMaxW=0;
let cPT=0, bPT=0, cBuiltT=0, bBuiltT=0, cBuiltS=0, bBuiltS=0, cCred=0, bCred=0;
const files = readdirSync(dir).filter(f => f.endsWith(".json")).sort();
for (const f of files) {
  const m = JSON.parse(readFileSync(`${dir}/${f}`, "utf8")).matches[0];
  if (m.result === "candidate-win") w++;
  else if (m.result === "baseline-win") l++;
  else if (m.result === "draw") d++;
  else e++;
  let pm0=0, pm1=0, pw0=0, pw1=0, pt0=0, pt1=0;
  for (const s of m.samples ?? []) {
    const p0 = s.players[0], p1 = s.players[1];
    pm0 = Math.max(pm0, p0.harvesters ?? 0); pm1 = Math.max(pm1, p1.harvesters ?? 0);
    pw0 = Math.max(pw0, (p0.counts?.GAWEAP ?? 0) + (p0.counts?.NAWEAP ?? 0));
    pw1 = Math.max(pw1, (p1.counts?.GAWEAP ?? 0) + (p1.counts?.NAWEAP ?? 0));
    pt0 = Math.max(pt0, CORE.reduce((a,k)=>a+(p0.counts?.[k]??0), 0));
    pt1 = Math.max(pt1, CORE.reduce((a,k)=>a+(p1.counts?.[k]??0), 0));
  }
  cPM += pm0; bPM += pm1; cMaxM = Math.max(cMaxM, pm0);
  cPW += pw0; bPW += pw1; cMaxW = Math.max(cMaxW, pw0);
  cPT += pt0; bPT += pt1;
  const ls = m.samples?.at(-1);
  cCred += ls?.players?.[0]?.creditsReceived ?? 0;
  bCred += ls?.players?.[1]?.creditsReceived ?? 0;
  const prod = m.telemetry?.specialty?.production;
  for (const u of CORE) { cBuiltT += prod?.[0]?.[u]?.factoryProducedTicks?.length ?? 0; bBuiltT += prod?.[1]?.[u]?.factoryProducedTicks?.length ?? 0; }
  for (const u of SUP)  { cBuiltS += prod?.[0]?.[u]?.factoryProducedTicks?.length ?? 0; bBuiltS += prod?.[1]?.[u]?.factoryProducedTicks?.length ?? 0; }
}
const n = files.length;
console.log(JSON.stringify({
  games: n, score: `${w}W - ${l}L - ${d}D - ${e}E`, netWins: w - l,
  avgPeakMiners: [+(cPM/n).toFixed(2), +(bPM/n).toFixed(2)], maxMiners: cMaxM,
  avgPeakWarFactories: [+(cPW/n).toFixed(2), +(bPW/n).toFixed(2)], maxWarFactories: cMaxW,
  avgPeakTanksOnField: [+(cPT/n).toFixed(2), +(bPT/n).toFixed(2)],
  avgCoreTanksProduced: [+(cBuiltT/n).toFixed(2), +(bBuiltT/n).toFixed(2)],
  totalCombatVehiclesProduced: [cBuiltT + cBuiltS, bBuiltT + bBuiltS],
  totalCreditsReceived: [cCred, bCred],
}, null, 2));
' /tmp/opencode/eval-arena64-brutal/jobs
```
