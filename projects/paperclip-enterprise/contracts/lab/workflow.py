"""报价协作离线实验。传入的身份、组织、时钟全部是演示数据。
只在两个本地 SQLite 数据库之间交互。不存在网络客户端或真实 ERP、OA 接口。
"""
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path
import hashlib
import json
import re
import sqlite3
import uuid

REQUEST = "请为 Q-017 v3 建报价协作房，邀请销售负责人、财务、售前、报价助手A、复核助手B，仅登记到OA，不外发"
QUOTE = {"number": "Q-017", "version": 3, "customer": "示例装备厂甲",
         "recipient": "buyer@example.invalid", "content": "工业装备一套，含调试",
         "price": 126000, "cost": 107100, "currency": "CNY", "action": "register_quote"}
ROLES = {"销售负责人": "sales_lead", "财务": "finance", "售前": "own_B",
         "报价助手A": "quote_A", "复核助手B": "review_B"}
OWNERS = {"quote_A": "own_A", "review_B": "own_B"}
YES, NO, WAIT = "通过", "驳回", "有条件通过"


class Stop(Exception):
    """校验不通过，停止自动执行。"""


def check(ok, message):
    if not ok:
        raise Stop(message)


def dump(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(obj):
    return hashlib.sha256(dump(obj).encode()).hexdigest()


def check_quote(q):
    check(set(q) == set(QUOTE) and q["action"] == "register_quote"
          and q["currency"] == "CNY", "只允许人民币报价在 OA 内部登记")
    check(all(type(q[k]) is int for k in ("price", "cost", "version"))
          and q["version"] > 0 and q["price"] > 0 and q["cost"] >= 0, "金额或版本错误")
    check(all(isinstance(q[k], str) and q[k].strip()
              for k in ("customer", "recipient", "content", "number")), "报价缺少关键字段")


def needs_finance(q):
    return 100 * (q["price"] - q["cost"]) < 18 * q["price"]  # 整元精确比较


def org_file():
    return json.loads(Path(__file__).with_name("organization.json").read_text(encoding="utf-8"))


class MockOA:
    """模拟审批单、表决与内部登记。业务键唯一。日志回调由调用方模拟。"""
    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.executescript("""
          CREATE TABLE IF NOT EXISTS applications(
            id INTEGER PRIMARY KEY, k TEXT UNIQUE, packet TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS decisions(
            event TEXT PRIMARY KEY, k TEXT, actor TEXT, result TEXT, UNIQUE(k,actor));
          CREATE TABLE IF NOT EXISTS receipts(
            id INTEGER PRIMARY KEY, k TEXT UNIQUE, packet TEXT NOT NULL);
        """)

    def create(self, p):
        with self.db as db:
            db.execute("INSERT INTO applications(k,packet) VALUES(?,?) ON CONFLICT(k) DO NOTHING",
                       (p["key"], dump(p)))
            number, body = db.execute("SELECT id,packet FROM applications WHERE k=?", (p["key"],)).fetchone()
            check(body == dump(p), "OA 业务键已绑定其他内容")
            return f"OA-{number:04d}"

    def record(self, p, actor, verdict, event):
        check(verdict in (YES, NO, WAIT) and event, "无效表决")
        self.verify(p)
        with self.db as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT k,actor,result FROM decisions WHERE event=?", (event,)).fetchone()
            if row:
                check(row == (p["key"], actor, verdict), "回调编号冲突")
                return
            check(actor in p["approvers"] and actor not in self.votes(p), "非指定审批人或重复表决")
            db.execute("INSERT INTO decisions VALUES(?,?,?,?)", (event, p["key"], actor, verdict))

    def verify(self, p):
        saved = self.db.execute("SELECT packet FROM applications WHERE k=?", (p["key"],)).fetchone()
        check(saved and saved[0] == dump(p), "与 OA 冻结单不一致")

    def votes(self, p):
        return dict(self.db.execute("SELECT actor,result FROM decisions WHERE k=?", (p["key"],)))

    def register(self, p):
        self.verify(p)
        check(self.votes(p) == {a: YES for a in p["approvers"]}, "OA 签批未齐")
        with self.db as db:
            db.execute("INSERT INTO receipts(k,packet) VALUES(?,?) ON CONFLICT(k) DO NOTHING",
                       (p["key"], dump(p)))
            return self.query(p)

    def query(self, p):
        row = self.db.execute("SELECT id,packet FROM receipts WHERE k=?", (p["key"],)).fetchone()
        check(row and row[1] == dump(p), "回执不明，转人工核对，禁止直接重发")
        return f"REG-{row[0]:04d}"

    def counts(self):
        return tuple(self.db.execute(f"SELECT count(*) FROM {name}").fetchone()[0]
                     for name in ("applications", "decisions", "receipts"))


class Lab:
    """每个租户+报价号保留一份活动状态。修改串行化，事件日志用于本地观察。"""
    def __init__(self, folder, tenant="T1", number="Q-017"):
        self.tenant, self.number = tenant, number
        self.scope = dump([tenant, number])
        self.db = sqlite3.connect(folder / "control.db")
        self.oa = MockOA(folder / "oa.db")
        self.db.executescript("""
          CREATE TABLE IF NOT EXISTS members(id TEXT PRIMARY KEY, body TEXT, active INTEGER);
          CREATE TABLE IF NOT EXISTS rooms(scope TEXT PRIMARY KEY, state TEXT);
          CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY,scope TEXT,actor TEXT,action TEXT,phase TEXT);
        """)

    def close(self):
        self.db.close()
        self.oa.db.close()

    def seed(self, org):
        """模拟由可信管理员首次导入。id 是本地全局 ID，禁止跨租户绑定 Agent。"""
        by_id = {m["id"]: m for m in org}
        check(len(org) == len(by_id), "目录有重复身份")
        for m in org:
            check(m["kind"] in ("agent", "human"), "身份类型不明")
            if m["kind"] == "agent":
                owner = by_id.get(m["owner"])
                check(owner and owner["kind"] == "human" and owner["tenant"] == m["tenant"],
                      "Agent 权属无效")
        with self.db as db:
            check(not db.execute("SELECT 1 FROM members").fetchone(), "本例仅允许首次导入")
            db.executemany("INSERT INTO members VALUES(?,?,1)", [(i, dump(m)) for i,m in by_id.items()])

    def revoke(self, actor):
        """模拟可信 HR 的撤权事件。只更改本地名册。"""
        self.principal(actor)
        with self.db as db:
            db.execute("UPDATE members SET active=0 WHERE id=?", (actor,))
            db.execute("INSERT INTO events(scope,actor,action,phase) VALUES(?,?,?,?)",
                       (self.scope, "HR", "撤权 " + actor, "已停用"))

    def principal(self, actor, kind=None, role=None):
        row = self.db.execute("SELECT body,active FROM members WHERE id=?", (actor,)).fetchone()
        check(row and row[1], "成员不存在或已撤权")
        m = json.loads(row[0])
        check(m["tenant"] == self.tenant, "跨租户禁止")
        check(not kind or kind == m["kind"], "主体类型不符")
        check(not role or role in m["roles"], "岗位未授权")
        return m

    def state(self):
        row = self.db.execute("SELECT state FROM rooms WHERE scope=?", (self.scope,)).fetchone()
        return json.loads(row[0]) if row else {}

    @contextmanager
    def change(self, actor, action):
        # 本地数据库事务，不承诺两库原子提交。
        with self.db as db:
            db.execute("BEGIN IMMEDIATE")
            s = self.state()
            yield s
            db.execute("INSERT OR REPLACE INTO rooms VALUES(?,?)", (self.scope, dump(s)))
            db.execute("INSERT INTO events(scope,actor,action,phase) VALUES(?,?,?,?)",
                       (self.scope, actor, action, s["phase"]))

    def propose(self, applicant, request, q):
        """受限中文语法仅生成候选方案。角色及委派权限由目录决定。"""
        self.principal(applicant, "human", "propose")
        check_quote(q)
        match = re.fullmatch(r"请为 (Q-[0-9]+) v([0-9]+) 建报价协作房，邀请(.+)，仅登记到OA，不外发", request)
        check(match and match[1] == self.number == q["number"] and int(match[2]) == q["version"],
              "请求范围或版本不符")
        names = match[3].split("、")
        check(len(names) == len(ROLES) and set(names) == set(ROLES), "参与者需完整且不得额外加人")
        entries = [json.loads(row[0]) for row in self.db.execute("SELECT body FROM members WHERE active=1")]
        participants = {}
        for name in names:
            role = ROLES[name]
            kind = "agent" if role in OWNERS else "human"
            ids = [m["id"] for m in entries if m["tenant"] == self.tenant
                   and role in m["roles"] and m["kind"] == kind]
            check(len(ids) == 1, "缺少唯一候选人，请人工核定 " + name)
            participants[role] = ids[0]
        check(len({applicant, *participants.values()}) == len(participants)+1, "申请人与各岗位必须独立")
        seats = {uid: uid for uid in participants.values()}
        for role, owner_role in OWNERS.items():
            aid = participants[role]
            uid = self.principal(aid, "agent", role)["owner"]
            check(uid == (applicant if role == "quote_A" else participants["own_B"]), "申请与 Agent 权属不匹配")
            self.principal(uid, "human", owner_role)
            seats[aid] = uid
        return {"tenant": self.tenant, "applicant": applicant, "seats": seats,
                "roles": participants, "quote": deepcopy(q), "request": request}

    def confirm(self, actor, plan):
        with self.change(actor, "人工确认建房并发送模拟邀请") as s:
            check(not s, "活动房间已存在")
            check(plan == self.propose(actor, plan["request"], plan["quote"]), "计划被替换")
            s.update(plan, accepted=[], phase="邀请中", epoch=0)

    def consent(self, actor, seat, accept=True):
        with self.change(actor, "受邀席位 " + seat) as s:
            self.principal(actor, "human")
            check(s.get("phase") == "邀请中" and s["seats"].get(seat) == actor,
                  "仅本人或指定 Agent 所有人可确认")
            check(seat not in s["accepted"], "已答复")
            if not accept:
                s["phase"] = "邀请被拒"
                return
            s["accepted"].append(seat)
            if set(s["accepted"]) == set(s["seats"]):
                s["phase"] = "待A领取"

    def parties(self, s):
        check(s, "尚未确认建房")
        self.principal(s["applicant"], "human", "propose")
        check(set(s["accepted"]) == set(s["seats"]), "邀约未完成")
        for role, actor in s["roles"].items():
            member = self.principal(actor, "agent" if role in OWNERS else "human", role)
            if role in OWNERS:
                self.principal(member["owner"], "human", OWNERS[role])
                check(member["owner"] == s["seats"][actor], "Agent 权属变更")

    def claim(self, actor, now):
        with self.change(actor, "领任务，租期 30 秒") as s:
            self.parties(s)
            step = "A" if actor == s["roles"]["quote_A"] else "B"
            check(actor in (s["roles"]["quote_A"], s["roles"]["review_B"]), "非指定 Agent")
            check(s["phase"] == f"待{step}领取" or
                  (s["phase"] == f"{step}处理中" and now >= s["lease"]["until"]), "未轮到或租约有效")
            s["epoch"] += 1
            s["lease"] = {"actor": actor, "until": now+30, "epoch": s["epoch"], "id": uuid.uuid4().hex}
            s["phase"] = f"{step}处理中"
            return s["lease"].copy()

    def lease(self, s, actor, token, step, now):
        self.parties(s)
        check(s["phase"] == f"{step}处理中" and token == s["lease"]
              and actor == token["actor"] and now < token["until"], "领取凭证已失效")

    def handoff(self, actor, token, target, now):
        with self.change(actor, "A 核价并交给 B") as s:
            self.lease(s, actor, token, "A", now)
            check(s["roles"]["review_B"] == target, "只可转派指定复核 Agent")
            q = s["quote"]
            s["output"] = {"quote_digest": digest(q), "profit": q["price"] - q["cost"]}
            s.update(phase="待B领取", lease=None)

    def review(self, actor, token, now):
        with self.change(actor, "B 核对报价与毛利") as s:
            self.lease(s, actor, token, "B", now)
            q = s["quote"]
            check(s["output"] == {"quote_digest": digest(q), "profit": q["price"]-q["cost"]},
                  "不接受变更后的结果")
            s.update(phase="已复核", lease=None)

    def revise(self, actor, q):
        with self.change(actor, "改版，废止旧版授权") as s:
            self.parties(s)
            check(actor == s["applicant"] and s["phase"] not in ("待查单", "已登记"), "当前不能改版")
            check_quote(q)
            check(q["number"] == self.number and q["version"] > s["quote"]["version"], "版本必须递增")
            for k in ("packet", "oa_id", "output", "lease"):
                s.pop(k, None)
            s.update(quote=q, phase="待A领取")

    def freeze(self, actor, now):
        with self.change(actor, "冻结报价及签批人") as s:
            self.parties(s)
            check(s["phase"] == "已复核" and actor == s["applicant"], "须由发起人冻结已复核报价")
            q = s["quote"]
            approvers = [s["roles"]["sales_lead"]]
            if needs_finance(q):
                approvers.append(s["roles"]["finance"])
            p = {"key": dump([self.tenant, self.number, q["version"], q["action"]]),
                 "tenant": self.tenant, "applicant": actor, "quote": q, "approvers": approvers,
                 "seats": s["seats"], "evidence": s["output"], "expires": now+1800, "policy": "margin18-v1"}
            s.update(packet=p, phase="已冻结")
            return digest(p)

    def guard(self, s, stamp, now):
        p = s.get("packet")
        check(p and digest(p) == stamp and s["quote"] == p["quote"], "审批快照已变更")
        check(now < p["expires"], "审批超时")
        self.parties(s)
        return p

    def submit(self, actor, stamp, now, lose_reply=False):
        with self.change(actor, "提交 OA 会签") as s:
            p = self.guard(s, stamp, now)
            check(actor == s["applicant"] and s["phase"] in ("已冻结", "会签中"), "无提交权限")
            oa_id = self.oa.create(p)
            if lose_reply:
                raise TimeoutError("模拟申请成功但回执丢失，可携原业务键再次提交")
            s.update(oa_id=oa_id, phase="会签中")
            return oa_id

    def vote(self, actor, stamp, decision, event_id, now):
        with self.change(actor, "OA 表决 " + decision) as s:
            self.principal(actor, "human")
            p = self.guard(s, stamp, now)
            check(actor in p["approvers"] and actor != s["applicant"], "非指定审批人或申请人自批")
            check(s["phase"] in ("会签中", "已批准"), "表决已关闭")
            self.oa.record(p, actor, decision, event_id)
            votes = self.oa.votes(p)  # 重新查 OA 结果，不依赖消息正文
            if any(v != YES for v in votes.values()):
                s["phase"] = "退回改版"
            elif set(votes) == set(p["approvers"]):
                s["phase"] = "已批准"

    def register_quote(self, actor, stamp, q, now, lose_reply=False):
        with self.change(actor, "登记前复查或核对回执") as s:
            self.principal(actor, "human")
            check(s and actor == s["applicant"], "仅发起人可请求登记")
            p = s.get("packet")
            check(p and digest(p) == stamp and q == p["quote"], "范围、内容或版本与审批不符")
            if s["phase"] in ("待查单", "已登记"):
                # 此分支只读外部回执，不因审批过期而重新发起登记。
                receipt = self.oa.query(p)
                s.update(receipt=receipt, phase="已登记")
                return receipt
            self.guard(s, stamp, now)
            check(s["phase"] == "已批准", "尚未取得全部独立批准")
            s["phase"] = "待查单"   # 先把意图持久化，再独立提交模拟 OA
        self.oa.register(p)
        if lose_reply:
            raise TimeoutError("模拟登记成功但未收到回执")
        return self.register_quote(actor, stamp, q, now)
