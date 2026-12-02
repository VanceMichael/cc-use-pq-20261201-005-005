# 辅助器具服务站

供基层服务站办理器具适配与借用。受理人员登记申请，评估人员录入尺寸和承载需求，库管检查设备，工作人员可以用一笔预约同时锁定器具与试配时段。试配完成后登记交接回单。归还后的器具需通过检查才能再次预约。已发出停用通知的器具在退回后留在维修区，主管解除通知后还需由库管复检。

## 运行

需要 Node.js 22 或更高版本。构建环境用锁文件安装依赖，执行 `npm run build` 后以 `npm start` 启动服务。服务默认只监听 `127.0.0.1:8080`。

- `STATION_STAFF_FILE` 指向部署者提供的 JSON 数组。每项有 `id`、`station`、`role` 和 `token`；同站编号唯一，令牌由部署者安全生成和保管。角色为 `intake`、`assessor`、`stock`、`dispatch`、`supervisor`。
- `STATION_JOURNAL` 指向站点数据文件，默认 `var/station.json`。将文件放在服务账户独占的本地磁盘上。一个数据文件由一个进程持有，运维时应使用一致的文件路径。
- 除 `GET /health` 外，各路径要求 `Authorization: Bearer …`。令牌绑定站点和角色，业务记录按站点隔离。

## 操作

所有写入使用 `POST /commands/<操作名>` 和 JSON 请求体。每个请求携带客户端生成的 `requestId`。同一工作人员以相同编号重试同一请求时收到原回执。带版本号的操作必须使用当前记录版本，冲突时重新读取业务记录。时间统一使用含毫秒的 UTC ISO 格式。创建申请和器具时的内部编号与实际交接回单编号可以分别管理。

| 业务 | 操作 | 主要字段 |
| --- | --- | --- |
| 受理申请 | `openCase` | `id`、`applicant`（`reference`、`contactChannel`、`district`）、`requestedKind`、`priority`、`targetAt` |
| 记录评估 | `assess` | `caseId`、`caseVersion`、`profile`（`kind`、`minWidthMm`、`maxWidthMm`、`loadKg`、`requiredFeatures`）、`evidence` |
| 登记与检查 | `registerAsset`、`inspect` | 登记时提供 `id`、`serial`、`kind`、`widthMm`、`loadKg`、`features`。检查时提供 `assetId`、`assetVersion`、`passed`、`note`。 |
| 开放时段 | `addSlot` | `id`、`specialist`、`kinds`、`startsAt`、`endsAt` |
| 办理预约 | `reserve` | 申请、器具和时段的编号及版本，即 `caseId`、`caseVersion`、`assetId`、`assetVersion`、`slotId`、`slotVersion`。 |
| 试配和交接 | `fit`、`handover` | 试配记录结果 `satisfactory` 和依据 `evidence`；交接记录 `serial`、`dueAt` 和 `receipt`。两者均携带申请编号和版本。 |
| 归还和清点 | `acceptReturn`、`clearReturn` | 归还核对 `serial`，登记 `receipt` 和 `condition`。清点填写 `passed` 和 `note`。 |
| 停用和解除 | `withdrawAsset`、`clearWithdrawal` | `assetId`、`assetVersion`、`notice`、`reason` |
| 修改、转介和释放 | `correctCase`、`redirect`、`release`、`expire`、`cancelFitting` | 携带申请编号和版本。修改填新截止时间、优先级、联系渠道和原因。转介填接收站与原因。取消与释放记录原因。 |
| 错贴标签核对 | `registerLabelReview`、`recordLabelFactCheck`、`issuePendingReturn`、`confirmLabelReview`、`cancelLabelReview`、`resolveFitReferral` | 核对单编号 `id`；登记两侧 `sides`（各含原回单 `receipt`、柜台当时读到的 `readSerial`、区分实物的 `marks`）；主管事实核对填 `pendingFacts`；待核对凭证填 `voucherId`、`reviewVersion`、`handoverReceipt`、`condition`、`marks`；最终确认填 `reviewVersion` 与两条 `mappings`（`receipt`、`assetId`、`evidence`）。命令同时提供 `registerLabelSwap`、`confirmLabelSwap`、`acceptPendingReturn`、`resolveLabelReview` 等同义别名。 |

器具类别为 `walker`、`wheelchair`、`bathing-chair`，优先级为 `routine` 和 `urgent`。本服务保存工作人员提交的适配参数，具体参数由站点人员确定。

## 查询与检查

`/desk` 按角色给出待办，`/cases/<id>` 查看申请，`/cases/<id>/plans` 查看适配候选，`/schedule/preview` 用当前库存与时段生成排班预览。预览不占用资源，预约通过写入命令确认。`/stock` 和 `/stock/capacity` 查看器具状态及数量，`/calendar?from=…&until=…` 查看时段，`/exceptions` 查看逾期与待检查记录。`/custody` 按回单追踪交接和归还（含核对期间出具的待核对凭证 `pendingReceipts`），`/custody/receipts/<id>` 按编号查询；交接回单返回 `printedSerial`（当时印在借条上的号码），若该回单属于错贴标签核对单，还返回 `labelReview`（读到的号码、核对状态与主管确认的实物 `confirmedAssetId`/`confirmedSerial`）。`/label-reviews` 与 `/label-reviews/<id>`（亦可用 `/label-swaps`、`/tag-reviews` 等同义路径）列出核对单及其两侧证据、事实待核和确认结果；`/fit-referrals` 列出纠正后转给评估员的适配核查。主管可回查申请或器具记录，以及 `/reports/activity?from=…&until=…` 的办理变化。报表区间左闭右开，当前待办按当前已提交数据计算。

## 错贴标签的核对与纠正

两件同型号器具的标签可能在发放前后被贴反，而两户持不同编号的借条把实物领走。系统把三层身份分开保存：内部器具记录 `Asset`（稳定对象，试配、检查结论、停用通知都挂在它上面）、借条/交接时印下的号码（`Handover.serial` 与核对单侧的 `readSerial`，作为不可改写的当时证据）、以及区分实物的标识（登记与凭证上的 `marks`，如刻字、二维码、磨损特征）。

办理流程：

1. **库管登记**（`stock` → `registerLabelReview`）：给出核对单编号，登记恰好两笔已存在的同站、同类别、不同器具的交接回单，逐侧记录柜台当时读到的标签号码和足以区分实物的标识。同一回单已有未取消核对单时拒绝重复登记。
2. **主管核对事实**（`supervisor` → `recordLabelFactCheck`）：记录仍待核的事实清单与说明，核对单版本递增；确认前核对单保持 `open`。
3. **待核对收件凭证**（`dispatch` → `issuePendingReturn`）：核对期间先到的家庭可取得凭证编号。它只证明实际收到一件实物：申请仍保持 `on-loan`、不写归还回单、不结清同号借条；对应器具仍为 `on-loan`，不能被重新预约。同一侧重复出证、凭证号重复或 `reviewVersion` 过旧都会被拒绝。
4. **主管确认对应关系并一次性纠正**（`supervisor` → `confirmLabelReview`）：必须对两侧分别给出证据充分的 `mappings`，且映射恰好是这两件登记器具的一个排列；单边缺失、证据为空、映射到 pair 之外的器具、版本过期均整体拒绝、不留任何写入。确认在单个日志事务内完成：
   - 两笔借用的 `hold.assetId` 改指核实的实物器具；核对期间已出凭证的一侧，把凭证采纳为该借用的归还记录并把器具置为待清点；主管确认前已按旧标签走完归还检查的，把检查结论（通过与否、备注、时间）迁移到实际针对的器具；
   - 停用通知随该笔借用的核对束迁移到确认的实物器具，碰撞（两侧都有未解除通知）不会静默覆盖；
   - 用核实实物重新比对该户评估参数；不满足时在申请上挂 `fitReferral` 并出现在评估员 `/desk` 与 `/fit-referrals`，原评估、试配与签发记录原样保留；评估员可用 `resolveFitReferral` 记录核查结论；
   - 若有第三笔预约/试配正挂在账上看似已归还的 pair 器具上，该预约被暂停并退回受理人（申请回到 `assessed`、释放时段、带 `deliveryPause` 标记），不会用另一户手里的设备补承诺；
   - 后来通过正常流程发生的真实归还始终优先，不会被纠正覆盖。
5. **防重复交换**：核对单一旦 `confirmed`，再次提交同一纠正（即使使用新的 `requestId`）返回 `label_review_confirmed`；同一 `requestId` 的重试由命令回执机制返回原结果。`cancelLabelReview` 可在确认前取消。

平时按实物编号正常签收的 `handover`/`acceptReturn`/`clearReturn` 流程不变；纠正后柜台按原回单编号即可查到当时印的号码和已确认的实物关联，后续归还检查与停用解除仍走原有命令。

执行 `npm test` 检查业务边界及冲突处理。完成构建后，`npm run accept` 使用临时站点数据走一遍 HTTP 流程，核对预约、停用、退回、关停重开后的回执，以及错贴标签登记、待核对凭证、一次确认纠正和重复纠正拒绝。
