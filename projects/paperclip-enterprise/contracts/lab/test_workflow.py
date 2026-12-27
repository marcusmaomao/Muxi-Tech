"""按主链和拒绝路径检查离线业务规则。每个用例独占临时目录。"""
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from workflow import Lab, QUOTE, REQUEST, YES, NO, WAIT, Stop, org_file


class Chain(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.l = Lab(self.folder)
        self.addCleanup(lambda: self.l.close())
        self.l.seed(org_file())
        self.q = QUOTE.copy()

    def reopen(self):
        self.l.close()
        self.l = Lab(self.folder)

    def invite(self):
        p = self.l.propose("sales", REQUEST, self.q)
        self.l.confirm("sales", p)
        return p

    def room(self):
        for seat, owner in self.invite()["seats"].items():
            self.l.consent(owner, seat)

    def checked(self):
        self.l.handoff("A", self.l.claim("A", 0), "B", 1)
        self.l.review("B", self.l.claim("B", 2), 3)

    def frozen(self):
        self.room()
        self.checked()
        self.stamp = self.l.freeze("sales", 4)

    def pending(self):
        self.frozen()
        self.l.submit("sales", self.stamp, 5)

    def vote(self, who, result=YES, event=None, now=6):
        self.l.vote(who, self.stamp, result, event or "evt-"+who, now)

    def approved(self):
        self.pending()
        self.vote("lead")
        self.vote("fin")

    def register(self, q=None, now=7, lost=False):
        return self.l.register_quote("sales", self.stamp, q or self.q, now, lost)

    def blocked(self, fn, *args):
        self.assertRaises(Stop, fn, *args)
        self.assertEqual(self.l.oa.counts()[2], 0)

    def test_01_normal(self):
        """15% 双人通过并取得唯一内部回执。"""
        self.approved()
        self.assertEqual(self.l.state()["packet"]["evidence"]["profit"], 18900)
        self.assertEqual(self.register(), "REG-0001")
        self.assertEqual(self.l.oa.counts(), (1, 2, 1))

    def test_02_preview(self):
        """提案不会创建房间，确认前不得添加隐含席位。"""
        p = self.l.propose("sales", REQUEST, self.q)
        self.assertFalse(self.l.state())
        self.blocked(self.l.claim, "A", 0)
        p["seats"]["ops"] = "ops"
        self.blocked(self.l.confirm, "sales", p)
        self.assertFalse(self.l.state())

    def test_03_scope(self):
        """语句请求外发、版本不符或额外加人均不接受。"""
        for text in [REQUEST+"并发送", REQUEST.replace("v3", "v4"),
                     REQUEST.replace("邀请", "邀请外部人、")]:
            with self.subTest(text=text):
                self.blocked(self.l.propose, "sales", text, self.q)

    def test_04_ambiguous(self):
        """目录中同岗多人时不随意选择。"""
        with TemporaryDirectory() as tmp:
            l = Lab(Path(tmp))
            try:
                l.seed(org_file()+[dict(org_file()[2], id="fin2")])
                self.assertRaisesRegex(Stop, "唯一候选", l.propose, "sales", REQUEST, self.q)
            finally:
                l.close()

    def test_05_tenant(self):
        """另一租户相同岗位不可替本租户签批。"""
        self.pending()
        self.assertRaisesRegex(Stop, "跨租户", self.vote, "outside")
        self.assertEqual(self.l.oa.counts(), (1, 0, 0))

    def test_06_owner(self):
        """其他申请人不能借用他人名下的报价 Agent。"""
        self.blocked(self.l.propose, "ops", REQUEST, self.q)

    def test_07_consent(self):
        """B 的邀请必须经 B 所有人同意。"""
        self.invite()
        self.blocked(self.l.consent, "sales", "B")
        self.blocked(self.l.consent, "B", "B")

    def test_08_pending(self):
        """未收齐同意不能领工。"""
        self.invite()
        self.blocked(self.l.claim, "A", 0)

    def test_09_declined(self):
        """成员拒绝邀请会阻断建房后的执行。"""
        self.invite()
        self.l.consent("fin", "fin", False)
        self.blocked(self.l.claim, "A", 0)

    def test_10_sequence(self):
        """B 不可提前领取 A 的任务。"""
        self.room()
        self.blocked(self.l.claim, "B", 0)

    def test_11_duplicate_claim(self):
        """有效租约内不能重复领取。"""
        self.room()
        self.l.claim("A", 0)
        self.blocked(self.l.claim, "A", 1)

    def test_12_old_lease(self):
        """到期可重领，旧凭证不可转派。"""
        self.room()
        old = self.l.claim("A", 0)
        self.blocked(self.l.handoff, "A", old, "B", 30)
        new = self.l.claim("A", 30)
        self.blocked(self.l.handoff, "A", old, "B", 31)
        self.l.handoff("A", new, "B", 31)

    def test_13_target(self):
        """只能交给指定 B。"""
        self.room()
        self.blocked(self.l.handoff, "A", self.l.claim("A", 0), "ops", 1)

    def test_14_owner_revoked(self):
        """Agent 所有人被停用，当次执行也要复查。"""
        self.room()
        token = self.l.claim("A", 0)
        self.l.revoke("sales")
        self.blocked(self.l.handoff, "A", token, "B", 1)

    def test_15_review(self):
        """未完成复核不能冻结。"""
        self.room()
        self.blocked(self.l.freeze, "sales", 1)

    def test_16_create_idempotent(self):
        """OA 创建成功后应答丢失，重启重试仍只有一单。"""
        self.frozen()
        self.assertRaises(TimeoutError, self.l.submit, "sales", self.stamp, 5, True)
        self.reopen()
        for t in (6, 7):
            self.assertEqual(self.l.submit("sales", self.stamp, t), "OA-0001")
        self.assertEqual(self.l.oa.counts(), (1, 0, 0))

    def test_17_self(self):
        """申请人不能自批。"""
        self.pending()
        self.blocked(self.vote, "sales")

    def test_18_agent(self):
        """两个 Agent 都不能签批。"""
        self.pending()
        for who in ("A", "B"):
            self.blocked(self.vote, who)

    def test_19_one_vote(self):
        """只有销售负责人一票不放行。"""
        self.pending()
        self.vote("lead")
        self.blocked(self.register)

    def test_20_duplicate_vote(self):
        """财务同一回调仅计一票，换编号重复表决、改内容重放均拒绝。"""
        self.pending()
        self.vote("fin")
        self.vote("fin")
        self.blocked(self.vote, "fin", YES, "new-id")
        self.blocked(self.vote, "fin", NO)
        self.blocked(self.register)
        self.assertEqual(self.l.oa.counts(), (1, 1, 0))

    def test_21_rejected(self):
        """任意驳回后旧版不可继续表决或登记。"""
        self.pending()
        self.vote("fin", NO)
        self.blocked(self.vote, "lead")
        self.blocked(self.register)

    def test_22_conditional(self):
        """有条件通过仍需改版。"""
        self.pending()
        self.vote("fin")
        self.vote("lead", WAIT)
        self.blocked(self.register)

    def test_23_mutation(self):
        """审批后更改任一关键字段不可登记。"""
        self.approved()
        for k, v in dict(customer="乙", recipient="x@example.invalid", content="变更条款",
                         action="send", price=126001, cost=1, version=4).items():
            with self.subTest(field=k):
                self.blocked(self.register, dict(self.q, **{k:v}))

    def test_24_stale(self):
        """v4 必须重新复核、提审，旧版及旧回调失效。"""
        self.approved()
        old = self.stamp
        self.q.update(version=4)
        self.l.revise("sales", self.q)
        self.blocked(self.register)
        self.checked()
        self.stamp = self.l.freeze("sales", 9)
        self.l.submit("sales", self.stamp, 10)
        self.blocked(self.l.vote, "lead", old, YES, "old", 11)
        self.blocked(self.register, self.q, 12)
        self.assertEqual(self.l.oa.counts(), (2, 2, 0))

    def test_25_expiry(self):
        """审批有效期末端不可再执行。"""
        self.approved()
        self.blocked(self.register, self.q, 1804)

    def test_26_access(self):
        """审批完成后财务撤权，写入前停止。"""
        self.approved()
        self.l.revoke("fin")
        self.blocked(self.register)

    def test_27_recovery(self):
        """回执丢失，重连数据库且过期后只读取已成功的登记。"""
        self.approved()
        self.assertRaises(TimeoutError, self.register, self.q, 7, True)
        self.assertEqual(self.l.state()["phase"], "待查单")
        self.reopen()
        self.assertEqual(self.register(now=2000), "REG-0001")
        self.assertEqual(self.register(now=2001), "REG-0001")
        self.assertEqual(self.l.oa.counts(), (1, 2, 1))

    def test_28_missing_receipt(self):
        """已记录意图，但 OA 未落库时只能查单或转人工，不自动补写。"""
        from unittest.mock import patch
        self.approved()
        with patch.object(self.l.oa, "register", side_effect=TimeoutError("模拟中断")):
            self.assertRaises(TimeoutError, self.register)
        self.assertRaisesRegex(Stop, "人工核对", self.register)
        self.assertEqual(self.l.oa.counts(), (1, 2, 0))

    def test_29_boundary(self):
        """毛利恰好 18% 时按示例规则仅销售负责人审批。"""
        self.q["cost"] = 103320
        self.pending()
        self.vote("lead")
        self.assertEqual(self.register(), "REG-0001")
        self.assertEqual(self.l.oa.counts(), (1, 1, 1))

    def test_30_reopen(self):
        """中途重启保留会签进度，第二位签批人继续完成流程。"""
        self.pending()
        self.vote("fin")
        self.reopen()
        self.vote("lead")
        self.assertEqual(self.register(), "REG-0001")


if __name__ == "__main__":
    unittest.main(verbosity=2)
