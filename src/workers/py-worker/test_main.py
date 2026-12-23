"""Offline regression tests. Run python3 -m unittest discover -s src/workers/py-worker."""

import json
import subprocess
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, call, patch

import main


PRICE = json.dumps({'name': 'Lamp', 'competitor_price': 49.50, 'scraped_at': '2099-01-01'})
JOB = dict(id='run', user_id='owner', scraper_id='scraper', competitor_id='shop', is_test_run=False)
LAUNCH = datetime(2026, 12, 21, 12, tzinfo=timezone.utc)


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.conn = MagicMock(closed=False)
        self.cursor = self.conn.cursor.return_value
        self.cursor.__enter__.return_value = self.cursor
        self.cursor.fetchone.return_value = (1,)
        self.start_patch(main, 'log_event')
        self.start_patch(main, 'get_db_connection', side_effect=AssertionError('unexpected DB request'))
        self.start_patch(main, 'validate_and_reconnect_if_needed', return_value=self.conn)
        self.details = self.start_patch(main, 'fetch_scraper_details', return_value={'python_script': 'pass'})
        self.start_patch(main.time, 'sleep')
        self.start_patch(main.psycopg2.extras, 'execute_values', side_effect=self.insert)
        self.clock = self.start_patch(main, 'datetime')
        self.clock.now.return_value = LAUNCH
        self.process = MagicMock(returncode=0)
        self.popen = self.start_patch(main.subprocess, 'Popen', side_effect=self.launch)
        self.writes = []
        self.saved = None

    def start_patch(self, target, attribute, **kwargs):
        replacement = patch.object(target, attribute, **kwargs)
        self.addCleanup(replacement.stop)
        return replacement.start()

    def launch(self, *args, **kwargs):
        self.clock.now.return_value = LAUNCH + timedelta(minutes=90)
        return self.process

    def insert(self, cursor, sql, rows, page_size):
        self.assertIn('scraper_id', sql)
        self.assertEqual(len(rows), page_size)
        self.writes.extend(rows)
        cursor.rowcount = len(rows) if self.saved is None else self.saved

    def run_job(self, stdout=PRICE, stderr='', preview=False, exit_code=0):
        self.process.communicate.return_value = (stdout, stderr)
        self.process.returncode = exit_code
        with patch.object(main, 'update_job_status') as status:
            main.process_job(self.conn, {**JOB, 'is_test_run': preview})
        args, kwargs = status.call_args
        self.assertEqual(args[1], 'run')
        return args[2], kwargs['product_count'], kwargs['error_message']

    def test_preview_counts_valid_prices_without_writes(self):
        self.assertEqual(self.run_job(preview=True), ('completed', 1, None))
        self.assertEqual(self.writes, [])
        self.cursor.execute.assert_not_called()

    def test_conservative_time_and_scope_across_chunks(self):
        with patch.object(main, 'DB_BATCH_SIZE', 1):
            self.assertEqual(self.run_job(PRICE + '\n' + PRICE, 'PROGRESS: 0 errors'), ('completed', 2, None))
        self.assertEqual(len(self.writes), 2)
        for row in self.writes:
            self.assertEqual(row[:3], ('owner', 'scraper', 'shop'))
            self.assertEqual(row[-1], LAUNCH)
        self.assertEqual(self.cursor.execute.call_count, 2)
        for args, _ in self.cursor.execute.call_args_list:
            sql, keys = args
            self.assertIn("sr.status = 'running'", sql)
            self.assertIn("sr.is_test_run IS NOT TRUE", sql)
            self.assertIn('FOR UPDATE OF sr', sql)
            self.assertEqual(keys, ('run', 'owner', 'scraper', 'shop'))

    def test_stop_during_execution_discards_buffer(self):
        self.cursor.fetchone.return_value = None
        self.assertEqual(self.run_job()[:2], ('failed', 0))
        self.assertEqual(self.writes, [])

    def test_stop_between_chunks_prevents_next_write(self):
        self.cursor.fetchone.side_effect = [(1,), None]
        with patch.object(main, 'DB_BATCH_SIZE', 1):
            state, count, message = self.run_job(PRICE + '\n' + PRICE)
        self.assertEqual((state, count), ('failed', 1))
        self.assertIn('1/2', message)
        self.assertEqual(len(self.writes), 1)

    def test_progress_and_terminal_updates_cannot_revive_finished_runs(self):
        for state in ['running', 'completed', 'failed']:
            self.cursor.rowcount = 0
            self.assertFalse(main.update_job_status(self.conn, 'run', state))
            sql, params = self.cursor.execute.call_args.args
            self.assertIn("WHERE id = %s AND status = 'running'", sql)
            self.assertEqual(params[-1], 'run')
            self.cursor.rowcount = 1
            self.assertTrue(main.update_job_status(self.conn, 'run', state))

    def test_empty_and_invalid_prices_cannot_succeed(self):
        self.assertEqual(self.run_job('')[:2], ('failed', 0))
        for value in [False, True, 0, -4, 'NaN', 'Infinity', 'invalid', None]:
            line = json.dumps({'name': 'Lamp', 'competitor_price': value})
            self.assertEqual(self.run_job(line)[:2], ('failed', 0))
        self.assertEqual(self.writes, [])

    def test_partial_save_fails_and_reports_actual_count(self):
        for self.saved in [0, 1]:
            state, count, message = self.run_job(PRICE + '\n' + PRICE)
            self.assertEqual((state, count), ('failed', self.saved))
            self.assertIn(f'{self.saved}/2', message)

    def test_partial_script_errors_keep_valid_rows_and_fail_the_run(self):
        self.assertEqual(self.run_job(PRICE + '\n{"name":')[:2], ('failed', 1))
        self.assertEqual(self.run_job(stderr='ERROR: failed to load product')[:2], ('failed', 1))
        self.assertEqual(self.run_job(exit_code=1)[:2], ('failed', 1))
        self.assertEqual(len(self.writes), 3)

    def test_timeout_does_not_save_buffer(self):
        self.process.communicate.side_effect = [
            subprocess.TimeoutExpired('script', 10), subprocess.TimeoutExpired('script', 3), (PRICE, '')
        ]
        self.cursor.fetchone.return_value = ('running',)
        with patch.object(main, 'SCRIPT_TIMEOUT_SECONDS', 13), \
                patch.object(main.time, 'monotonic', side_effect=[0, 0, 10, 10, 13, 13]):
            state, count, message = self.run_job()
        self.assertEqual((state, count), ('failed', 0))
        self.assertIn('timed out after 13 seconds', message)
        self.assertEqual(self.process.communicate.call_args_list, [call(timeout=10), call(timeout=3), call()])
        self.process.kill.assert_called_once()
        self.assertFalse(self.writes)

    def test_confirmed_cancellation_kills_and_drains_without_status_change(self):
        for state in ['stopped', 'failed', 'cancelled']:
            with self.subTest(state=state):
                self.process.reset_mock()
                self.cursor.fetchone.return_value = (state,)
                self.process.communicate.side_effect = [subprocess.TimeoutExpired('script', 10), (PRICE, '')]
                with patch.object(main, 'update_job_status') as status:
                    main.process_job(self.conn, JOB)
                self.cursor.execute.assert_called_with("SELECT status FROM scraper_runs WHERE id = %s", ('run',))
                self.assertEqual(self.process.communicate.call_args_list, [call(timeout=10), call()])
                self.process.kill.assert_called_once()
                status.assert_not_called()
                self.assertFalse(self.writes)

    def test_transient_database_error_does_not_kill_or_discard_prices(self):
        self.process.communicate.side_effect = [
            subprocess.TimeoutExpired('script', 10), subprocess.TimeoutExpired('script', 10), (PRICE, '')
        ]
        self.cursor.fetchone.side_effect = [main.psycopg2.OperationalError('unavailable'), ('running',), (1,)]
        self.assertEqual(self.run_job(), ('completed', 1, None))
        self.process.kill.assert_not_called()
        self.assertEqual(len(self.writes), 1)
        self.assertEqual(self.writes[0][-1], LAUNCH)

    def test_broken_filters_never_launch_unfiltered_scrapes(self):
        self.details.return_value['scrape_only_own_products'] = True
        self.cursor.execute.side_effect = RuntimeError('filter query failed')
        self.assertEqual(self.run_job()[:2], ('failed', 0))
        self.assertIn('our_retail_price IS NOT NULL', self.cursor.execute.call_args.args[0])
        self.popen.assert_not_called()
        self.assertFalse(self.writes)


if __name__ == '__main__':
    unittest.main()
