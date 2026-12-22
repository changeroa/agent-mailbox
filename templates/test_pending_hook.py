# python3 -m unittest discover -s templates  -- detector contract, no network
import unittest
import pending_hook as h

class Decide(unittest.TestCase):
    def test_wakes_on_new_latest_then_cooldown(self):
        wake, s = h.decide({}, {"new": 1, "latest": "A"}, 1000)
        self.assertTrue(wake)
        self.assertEqual(h.decide(s, {"new": 1, "latest": "A"}, 1000 + 60), (False, s))
        self.assertTrue(h.decide(s, {"new": 1, "latest": "A"}, 1000 + h.COOLDOWN)[0], "same batch again after 30 min")
        self.assertTrue(h.decide(s, {"new": 2, "latest": "B"}, 1000 + 60)[0], "new mail wakes at once")

    def test_empty_resets(self):
        _, s = h.decide({}, {"new": 1, "latest": "A"}, 1000)
        wake, s2 = h.decide(s, {"new": 0, "latest": None}, 1100)
        self.assertFalse(wake)
        self.assertTrue(h.decide(s2, {"new": 1, "latest": "A"}, 1200)[0])

if __name__ == "__main__":
    unittest.main()
