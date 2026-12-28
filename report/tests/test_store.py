from datetime import timedelta
from pathlib import Path
import tempfile
import unittest

from app.store import Store, now


class StoreCacheAndPruneTest(unittest.TestCase):
    def test_prune_removes_only_expired_blocked_and_job_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp) / "reports.sqlite3")
            old_ts = (now() - timedelta(days=30)).isoformat()
            fresh_ts = now().isoformat()
            with store._open() as db:
                db.execute(
                    "INSERT INTO blocked VALUES (?, ?, ?)",
                    ("old-group", old_ts, "expired"),
                )
                db.execute(
                    "INSERT INTO blocked VALUES (?, ?, ?)",
                    ("fresh-group", fresh_ts, "recent"),
                )
                db.execute(
                    "INSERT INTO job_evidence VALUES (?, ?, ?, ?, ?)",
                    ("k1", "https://example.com/1", "q1", old_ts, "{}"),
                )
                db.execute(
                    "INSERT INTO job_evidence VALUES (?, ?, ?, ?, ?)",
                    ("k2", "https://example.com/2", "q2", fresh_ts, "{}"),
                )

            removed = store.prune(retention_days=14)
            self.assertEqual(removed, {"blocked": 1, "job_evidence": 1})
            with store._open() as db:
                blocked_ids = [
                    row[0] for row in db.execute("SELECT group_id FROM blocked").fetchall()
                ]
                job_keys = [
                    row[0]
                    for row in db.execute("SELECT job_key FROM job_evidence").fetchall()
                ]
            self.assertEqual(blocked_ids, ["fresh-group"])
            self.assertEqual(job_keys, ["k2"])

    def test_prune_stale_research_preserves_referenced_and_fresh_rows(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp) / "reports.sqlite3")
            old_ts = (now() - timedelta(days=30)).isoformat()
            fresh_ts = now().isoformat()
            with store._open() as db:
                db.execute(
                    "INSERT INTO research VALUES (?, ?, ?, '[]', 1, ?)",
                    ("old-orphan", old_ts, "{}", old_ts),
                )
                db.execute(
                    "INSERT INTO research VALUES (?, ?, ?, '[]', 1, ?)",
                    ("old-referenced", old_ts, "{}", old_ts),
                )
                db.execute(
                    "INSERT INTO research VALUES (?, ?, ?, '[]', 1, ?)",
                    ("fresh-key", fresh_ts, "{}", fresh_ts),
                )
                db.execute("INSERT INTO drafts (group_id, key, body, updated_at) VALUES (?, ?, ?, ?)", ("g1", "old-referenced", "{}", fresh_ts))
                db.execute("INSERT INTO evidence VALUES (?, ?, ?)", ("old-orphan", "e1", "{}"))
                db.execute("INSERT INTO evidence VALUES (?, ?, ?)", ("old-referenced", "e2", "{}"))
                db.execute("INSERT INTO evidence VALUES (?, ?, ?)", ("fresh-key", "e3", "{}"))
                db.execute("INSERT INTO claims VALUES (?, ?, ?)", ("old-claim", old_ts, "owner1"))
                db.execute("INSERT INTO claims VALUES (?, ?, ?)", ("fresh-claim", fresh_ts, "owner2"))

            removed = store.prune_stale_research(retention_days=14)
            self.assertEqual(removed, {"research": 1, "evidence": 1, "claims": 1})
            with store._open() as db:
                keys = sorted(r[0] for r in db.execute("SELECT key FROM research").fetchall())
                ev_ids = sorted(r[0] for r in db.execute("SELECT evidence_id FROM evidence").fetchall())
                claims = [r[0] for r in db.execute("SELECT name FROM claims").fetchall()]
            self.assertEqual(keys, ["fresh-key", "old-referenced"])
            self.assertEqual(ev_ids, ["e2", "e3"])
            self.assertEqual(claims, ["fresh-claim"])

    def test_prune_stale_drafts_removes_only_expired_drafts(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp) / "reports.sqlite3")
            old_ts = (now() - timedelta(days=30)).isoformat()
            fresh_ts = now().isoformat()
            with store._open() as db:
                db.execute(
                    "INSERT INTO drafts (group_id, key, body, updated_at) VALUES (?, ?, ?, ?)",
                    ("old-draft", "k1", "{}", old_ts),
                )
                db.execute(
                    "INSERT INTO drafts (group_id, key, body, updated_at) VALUES (?, ?, ?, ?)",
                    ("fresh-draft", "k2", "{}", fresh_ts),
                )

            removed = store.prune_stale_drafts(retention_days=14)
            self.assertEqual(removed, {"drafts": 1})
            with store._open() as db:
                remaining = [r[0] for r in db.execute("SELECT group_id FROM drafts").fetchall()]
            self.assertEqual(remaining, ["fresh-draft"])

    def test_prune_all_removes_all_expired_records_in_single_transaction(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(Path(tmp) / "reports.sqlite3")
            old_ts = (now() - timedelta(days=30)).isoformat()
            fresh_ts = now().isoformat()
            with store._open() as db:
                db.execute("INSERT INTO blocked VALUES (?, ?, ?)", ("old-g", old_ts, "expired"))
                db.execute("INSERT INTO blocked VALUES (?, ?, ?)", ("fresh-g", fresh_ts, "recent"))
                db.execute(
                    "INSERT INTO job_evidence VALUES (?, ?, ?, ?, ?)",
                    ("k1", "https://example.com/1", "q1", old_ts, "{}"),
                )
                db.execute(
                    "INSERT INTO drafts (group_id, key, body, updated_at) VALUES (?, ?, ?, ?)",
                    ("old-draft", "k-old", "{}", old_ts),
                )
                db.execute(
                    "INSERT INTO drafts (group_id, key, body, updated_at) VALUES (?, ?, ?, ?)",
                    ("fresh-draft", "k-ref", "{}", fresh_ts),
                )
                db.execute("INSERT INTO research VALUES (?, ?, ?, '[]', 1, ?)", ("k-old", old_ts, "{}", old_ts))
                db.execute("INSERT INTO research VALUES (?, ?, ?, '[]', 1, ?)", ("k-ref", old_ts, "{}", old_ts))
                db.execute("INSERT INTO evidence VALUES (?, ?, ?)", ("k-old", "e-old", "{}"))
                db.execute("INSERT INTO evidence VALUES (?, ?, ?)", ("k-ref", "e-ref", "{}"))
                db.execute("INSERT INTO claims VALUES (?, ?, ?)", ("old-claim", old_ts, "o1"))

            removed = store.prune_all(retention_days=14)
            self.assertEqual(
                removed,
                {
                    "blocked": 1,
                    "job_evidence": 1,
                    "drafts": 1,
                    "research": 1,
                    "evidence": 1,
                    "claims": 1,
                },
            )
            with store._open() as db:
                self.assertEqual([r[0] for r in db.execute("SELECT group_id FROM blocked").fetchall()], ["fresh-g"])
                self.assertEqual([r[0] for r in db.execute("SELECT group_id FROM drafts").fetchall()], ["fresh-draft"])
                self.assertEqual([r[0] for r in db.execute("SELECT key FROM research").fetchall()], ["k-ref"])
                self.assertEqual([r[0] for r in db.execute("SELECT evidence_id FROM evidence").fetchall()], ["e-ref"])

    def test_claim_renew_release_and_working_lifecycle(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "reports.sqlite3"
            store_a = Store(db_path)
            store_b = Store(db_path)

            self.assertTrue(store_a.claim("job-1"))
            self.assertFalse(store_b.claim("job-1"))
            store_a.renew("job-1")
            store_a.release("job-1")
            self.assertTrue(store_b.claim("job-1"))

            with store_b.working("job-1"):
                self.assertFalse(store_a.claim("job-1"))
            self.assertTrue(store_a.claim("job-1"))


if __name__ == "__main__":
    unittest.main()
