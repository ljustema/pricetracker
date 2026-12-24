"""Offline regression tests for Homeroom's EAN-only importer."""
import contextlib
import io
import json
import unittest
from unittest.mock import patch, MagicMock
from scrapers import homeroom as h


class HomeroomTests(unittest.TestCase):
    def run_rows(self, rows, **context):
        out = io.StringIO()
        err = io.StringIO()
        with patch.object(h, 'fetch_all_pages_for_category', return_value=rows), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            h.scrape(context)
        return [json.loads(x) for x in out.getvalue().splitlines()], err.getvalue()

    def test_only_matchable_prices_are_sent_to_the_worker(self):
        item = dict(ean='0123456789012', currentPrice='99,50', subBrand='Lamp', name='Star', inStock=True, stockQuantity=12)
        data = [dict(item, sku='retailer-id')]
        data += [dict(item, sku=f'internal-{i}', ean=None) for i in range(127)]
        rows, log = self.run_rows(data)
        self.assertIn('skipped 127 without usable EAN', log)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['ean'], '0123456789012')
        self.assertIsNone(rows[0]['sku'])
        self.assertEqual(rows[0]['competitor_price'], 99.5)
        self.assertEqual(rows[0]['currency_code'], 'SEK')
        self.assertEqual(rows[0]['stock_data']['quantity'], 12)

    def test_rejects_empty_results_or_invalid_identifiers_and_prices(self):
        for value in [False, '---', '1234567', '00000000', '1111111111111', '12345678901234', '5.005', '１２３４５６７８']:
            self.assertIsNone(h.listing_ean(value))
        for r in [dict(currentPrice=0), dict(currentPrice='NaN'), dict(currencyCode='EUR'), dict(ean=None)]:
            with self.assertRaises(ValueError):
                self.run_rows([{**dict(ean='12345678', currentPrice=2, name='test'), **r}])

    def test_owned_filter_cannot_accept_internal_sku(self):
        rows = [dict(sku='1',ean='12345678',currentPrice=5,name='A'),
                dict(sku='2',ean='12345679',currentPrice=9,name='B')]
        accepted, _ = self.run_rows(rows, scrape_only_own_products=True, own_product_eans=['12345679'])
        self.assertEqual([row['name'] for row in accepted], ['B'])

    @patch('scrapers.homeroom.time.sleep')
    @patch('requests.Session')
    def test_pagination_requires_continuous_result_offsets(self, session, _sleep):
        get = session.return_value.__enter__.return_value.get

        def page(low, high):
            response = MagicMock()
            response.json.return_value = dict(articles=[{}, {}], count=dict(total=4, pagelower=low, pageupper=high))
            return response

        get.side_effect = [page(1,2), page(2,4)]
        self.assertEqual(len(h.fetch_all_pages_for_category('https://example.invalid/')), 4)
        self.assertEqual(get.call_count, 2)
        first, last = page(1, 3), page(1, 4)
        first.json.return_value['articles'] = [{}, {}, {}]
        last.json.return_value['articles'] = [{}]
        get.side_effect = [first, last]
        self.assertEqual(len(h.fetch_all_pages_for_category('https://example.invalid/')), 4)
        for bad in [page(1,2), page(3,6), page(4,5)]:
            get.side_effect = [page(1,2),bad]
            if bad.json()['count']['pageupper']==6:
                bad.json.return_value['articles']=[]
            with self.assertRaises(ValueError):
                h.fetch_all_pages_for_category('https://example.invalid/')
