import unittest
import promo_gate


class PromoGateTest(unittest.TestCase):
    def test_accepts_organic_human_promo_and_rejects_slop_and_redlines(self):
        dna_link = {'targetMinChars': 60, 'targetMaxChars': 400, 'includeLink': True}
        dna_nolink = {'targetMinChars': 60, 'targetMaxChars': 400, 'includeLink': False}
        good = (
            '之前折腾 Claude 代理，改了一整晚节点还是连不上，去 scamalytics.com 一查全是机房段。\n'
            '后来才知道是住宅出口和 claude.ai 后台风控域名没分流干净。\n'
            '我自己一直在用的现成方案放主页置顶了，懒得折腾的直接去主页看\n'
            '#Claude #AI工具'
        )
        res = promo_gate.validate_promo_draft(good, dna=dna_link)
        self.assertTrue(res['ok'], res)
        self.assertTrue(promo_gate.validate_promo_draft(good, dna=dna_nolink)['ok'])

        for bad in (
            good + '——真正的解决方案！',
            good.replace('直接去主页看', '直接看 https://buttonclaude.com'),
            good.replace('直接去主页看', '直接看 buttonclaude .com'),
            'Claude 分流清单，11 月 22 日更新！\n' + good,
            '这两天有人问我怎么配 Claude。\n地址固定，出口自己用。\n直接去主页置顶看。',
            '永不封号，无限流量。\n直接去主页置顶看。',
        ):
            self.assertFalse(promo_gate.validate_promo_draft(bad, dna=dna_link)['ok'])

        # 14-day similarity rejection
        self.assertFalse(promo_gate.validate_promo_draft(good, dna=dna_link, recent_texts=[good])['ok'])


if __name__ == '__main__':
    unittest.main()
