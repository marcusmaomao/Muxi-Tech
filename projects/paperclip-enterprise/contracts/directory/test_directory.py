from datetime import date
from pathlib import Path
import unittest
from check_directory import choose, load, validate


class TestDirectory(unittest.TestCase):
    def setUp(self):
        self.data = load(Path(__file__).parent)
        self.day = date(2026, 12, 26)

    def preview(self):
        return validate(self.data, self.day)

    def bad(self, table, index, key, value, message):
        self.data[table][index][key] = value
        self.assertRaisesRegex(ValueError, message, self.preview)

    def test_names(self):
        p = self.preview()
        self.assertEqual(len(p["单选任职候选"]), 4)
        self.assertEqual(choose(p, "U01", "J01")["人员"], "U01")
        self.assertEqual(choose(p, "U02", "J02")["人员"], "U02")

    def test_dual(self):
        p = self.preview()
        self.assertEqual(choose(p, "U02", "J02")["岗位"], "review")
        self.assertEqual(choose(p, "U02", "J03")["岗位"], "sales_lead")
        for selection in ("", "J02,J03", "J01"):
            self.assertRaises(ValueError, choose, p, "U02", selection)

    def test_disabled(self):
        p = self.preview()
        self.assertEqual(p["禁用人员"], ["U04"])
        self.assertRaises(ValueError, choose, p, "U04", "J05")

    def test_expired(self):
        self.day = date(2027, 4, 1)
        self.assertRaises(ValueError, choose, self.preview(), "U02", "J03")

    def test_missing(self):
        self.bad("org_unit", 1, "parent_id", "XX", "缺父")

    def test_loop(self):
        self.bad("org_unit", 0, "parent_id", "SA", "循环")

    def test_id(self):
        self.bad("person", 1, "external_id", "U01", "重复 ID")

    def test_identity(self):
        self.bad("person", 1, "subject", "sub01", "重复登录身份")

    def test_interval(self):
        self.bad("assignment", 2, "valid_to", "2025-09-01", "任期反转")

    def test_tenant(self):
        self.bad("person", 1, "tenant_id", "t2", "混合租户")


if __name__ == "__main__":
    unittest.main()
