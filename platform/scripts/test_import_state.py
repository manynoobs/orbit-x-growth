import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

path = Path(__file__).with_name('import_state.py')
spec = importlib.util.spec_from_file_location('import_state', path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ImportTest(unittest.TestCase):
    def test_real_archives_and_provenance_use_numbers_not_array_positions(self):
        with patch.dict(module.os.environ, {}, clear=True):
            payload = module.build(offline=True)
        self.assertEqual(len(payload['items']), 130)
        provenance = module.manifest_sources()
        for filename, workflow, count in [('posts.json', 'buffer-hourly', 100), ('social30.json', 'social30', 30)]:
            manifest = json.loads((module.ROOT / filename).read_text())
            actual = {row['id']: row for row in payload['items'] if row['workflowId'] == workflow}
            self.assertEqual(len(actual), count)
            for entry in manifest:
                row = actual[f'{workflow}:{entry["number"]}']
                self.assertEqual(row['text'], entry['text'])
                self.assertEqual((row['sourceText'], row['sourceUrl']), provenance[(workflow, entry['number'])])
                self.assertEqual(row.get('bufferPostId'), entry.get('publishedId'))
                self.assertEqual(row['status'], 'waiting')

    def test_legacy_channel_pagination_is_scoped(self):
        class Client:
            def __init__(self, key):
                pass
            def channels(self, organization):
                assert organization == module.ORG
                return [{'id': module.CHANNEL, 'name': 'main_publisher', 'service': 'twitter'}]
            def gql(self, query, variables=None):
                assert variables['input']['organizationId'] == module.ORG
                assert variables['input']['filter']['channelIds'] == [module.CHANNEL]
                after = variables['after']
                return {'posts': {'edges': [{'node': {'id': 'p' + str(after), 'channelId': module.CHANNEL}}],
                                  'pageInfo': {'hasNextPage': not after, 'endCursor': 'page2'}}}
        with patch.object(module, 'Client', Client):
            rows, channels = module.read_buffer('test')
        self.assertEqual(len(rows), 2)
        self.assertEqual(len(channels), 1)

    def test_missing_provenance_keeps_archive_and_reports_missing_source(self):
        with patch.object(module, 'manifest_sources', side_effect=RuntimeError()):
            payload = module.build(offline=True)
        self.assertEqual(len(payload['items']), 130)
        self.assertEqual(payload['settings']['sourceHealth']['manifest-provenance']['status'], 'unavailable')
        self.assertTrue(all(r['sourceText'] is None for r in payload['items']))


if __name__ == '__main__':
    unittest.main()
