import importlib.util
from pathlib import Path
import sqlite3
import tempfile
import unittest

path = Path(__file__).with_name('import_training.py')
spec = importlib.util.spec_from_file_location('import_training', path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ImportTrainingTest(unittest.TestCase):
    def test_preserves_statuses_quotes_and_source_relationships(self):
        with tempfile.TemporaryDirectory() as directory:
            db_path = Path(directory) / 'training.db'
            db = sqlite3.connect(db_path)
            for table, columns in module.TABLE_COLUMNS.items():
                definitions = ', '.join(f'"{name}"' for name in columns)
                db.execute(f'CREATE TABLE "{table}" ({definitions})')
            db.execute('INSERT INTO rules VALUES (1, "fact", "原始規則", "完整引用句", "禁用句", "原始來源", "confirmed", "2026-01-01")')
            db.execute('INSERT INTO wb_rules VALUES (2, "tone", "保留這個語氣", "observing")')
            db.execute('INSERT INTO wb_feedback VALUES (3, "candidate-7", 12, 4, "reject", "保留回饋原文", "before quote", "after quote", "骨架", "賣點", "now", "rule-3")')
            db.execute('INSERT INTO gold VALUES (4, 5, "金樣原文", "人工備註", "now")')
            db.execute('INSERT INTO feedback_log VALUES (6, 5, "草稿原文", "修正引句", "now")')
            db.execute('INSERT INTO train_sessions VALUES (5, "now", "complete", "訓練備註")')
            db.execute('INSERT INTO style VALUES ("voice", "語氣指南", "hash", "now")')
            db.execute('INSERT INTO patterns VALUES ("p1", "hook", "opening", "完整開頭", "完整結構", "why", "[1,2]", "gold:4", 0, "now", 9, 2, 1.5)')
            db.commit()
            db.close()

            payload = module.read_training(db_path)
            rule = payload['engineRules'][0]
            self.assertEqual(payload['id'], 'promo')
            self.assertEqual(rule['status'], 'confirmed')
            self.assertEqual(rule['quote'], '完整引用句')
            self.assertEqual(rule['source'], '原始來源')
            self.assertEqual(payload['workbenchRules'][0]['status'], 'observing')
            feedback = payload['workbenchFeedback'][0]
            self.assertEqual(feedback['candidate_id'], 'candidate-7')
            self.assertEqual(feedback['source_id'], 12)
            self.assertEqual(feedback['reason'], '保留回饋原文')
            self.assertEqual(feedback['before_text'], 'before quote')
            self.assertEqual(payload['gold'][0]['text'], '金樣原文')
            self.assertEqual(payload['feedbackHistory'][0]['feedback'], '修正引句')
            self.assertEqual(payload['trainingSessions'][0]['status'], 'complete')
            self.assertEqual(payload['styles'][0]['guide'], '語氣指南')
            self.assertEqual(payload['patterns'][0]['evidence_ids'], '[1,2]')
            self.assertEqual(payload['patterns'][0]['source'], 'gold:4')
            self.assertEqual(module.counts(payload), {
                'engineRules': 1, 'workbenchRules': 1, 'workbenchFeedback': 1, 'gold': 1,
                'feedbackHistory': 1, 'trainingSessions': 1, 'styles': 1, 'patterns': 1})

    def test_source_is_opened_read_only(self):
        with tempfile.TemporaryDirectory() as directory:
            db_path = Path(directory) / 'training.db'
            db = sqlite3.connect(db_path)
            db.execute('CREATE TABLE rules (id, kind, text, quote, ban, source, status, created_at)')
            db.commit()
            db.close()
            with self.assertRaises(sqlite3.OperationalError):
                connection = sqlite3.connect(db_path.as_uri() + '?mode=ro', uri=True)
                connection.execute('DELETE FROM rules')


if __name__ == '__main__':
    unittest.main()
