"""Tests for the calculations in scripts/build_data.py. They need no network.

python -m unittest discover tests
"""

import sys
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import build_data as bd

NOW = datetime(2026, 12, 27, 12, 30, tzinfo=UTC)


class SubIndex(unittest.TestCase):
    def test_category_limits(self):
        for table, (step, _, breakpoints) in bd.AQI_BREAKPOINTS.items():
            for concentration, index in breakpoints[:-1]:
                with self.subTest(table=table, concentration=concentration):
                    self.assertEqual(bd.sub_index(table, concentration), index)
                    if (table, index) != ("ozone_8h", 300):
                        self.assertEqual(bd.sub_index(table, concentration + step), index + 1)

    def test_concentrations_are_truncated_not_rounded(self):
        self.assertEqual(bd.sub_index("pm2_5", 9.09), 50)
        self.assertEqual(bd.sub_index("pm10", 54.9), 50)

    def test_index_continues_above_500(self):
        self.assertGreater(bd.sub_index("pm2_5", 400), 500)

    def test_eight_hour_ozone_stops_at_300(self):
        self.assertEqual(bd.sub_index("ozone_8h", 500), 300)

    def test_one_hour_ozone_starts_at_125_ppb(self):
        self.assertIsNone(bd.sub_index("ozone_1h", 124))
        self.assertEqual(bd.sub_index("ozone_1h", 125), 101)


class PollutantIndex(unittest.TestCase):
    def test_needs_18_of_24_hours(self):
        self.assertIsNone(bd.pollutant_index("pm2_5", [10.0] * 17 + [None] * 7))
        self.assertIsNotNone(bd.pollutant_index("pm2_5", [10.0] * 18 + [None] * 6))

    def test_no2_uses_the_highest_hour(self):
        peak = 100 * bd.UGM3_PER_PPB["nitrogen_dioxide"]
        self.assertEqual(bd.pollutant_index("nitrogen_dioxide", [0.0] * 23 + [peak]), 100)

    def test_co_uses_the_highest_eight_hour_mean(self):
        level = 4.4 * 1000 * bd.UGM3_PER_PPB["carbon_monoxide"]
        self.assertEqual(bd.pollutant_index("carbon_monoxide", [0.0] * 16 + [level] * 8), 50)

    def test_single_high_so2_hour_stops_at_200(self):
        peak = 900 * bd.UGM3_PER_PPB["sulphur_dioxide"]
        self.assertEqual(bd.pollutant_index("sulphur_dioxide", [0.0] * 23 + [peak]), 200)


class AqiFields(unittest.TestCase):
    def test_average_covers_the_last_24_hours(self):
        fields = bd.aqi_fields({"pm2_5": [500.0] * 24 + [10.0] * 24})
        self.assertEqual(fields["pm2_5_24h_mean"], 10.0)
        self.assertEqual(fields["pm2_5_24h_hours"], 24)

    def test_highest_index_sets_the_aqi_and_stops_at_500(self):
        fields = bd.aqi_fields({"pm2_5": [40.0] * 24, "pm10": [2000.0] * 24})
        self.assertEqual((fields["aqi"], fields["aqi_category"], fields["aqi_pollutant"]), (500, "Hazardous", "pm10"))
        self.assertGreater(fields["aqi_indices"]["pm10"], 500)

    def test_dust_does_not_count(self):
        self.assertIsNone(bd.aqi_fields({"dust": [900.0] * 24})["aqi"])

    def test_no_data_gives_null_not_zero(self):
        fields = bd.aqi_fields({})
        self.assertIsNone(fields["aqi"])
        self.assertIsNone(fields["aqi_category"])
        self.assertIsNone(fields["pm2_5_24h_mean"])


class Readings(unittest.TestCase):
    def test_negative_and_non_numeric_values_are_missing(self):
        for value in (-1, float("nan"), None, "12", True):
            with self.subTest(value=value):
                self.assertIsNone(bd.clean(value))
        self.assertEqual(bd.clean(0), 0)

    def test_hours_without_data_stay_null(self):
        history = bd.History(NOW, {})
        series = history.series([(history.end, 5.0), (history.end - timedelta(hours=2), 7.0)])
        self.assertEqual(series[-3:], [7.0, None, 5.0])

    def test_stale_reading_has_no_aqi(self):
        history = bd.History(NOW, {})
        series = {"pm2_5": [10.0] * bd.HISTORY_HOURS}
        self.assertIsNotNone(bd.aqi_at(NOW - timedelta(hours=24), NOW, history, series)["aqi"])
        self.assertIsNone(bd.aqi_at(NOW - timedelta(hours=25), NOW, history, series)["aqi"])

    def test_forecast_hours_are_refused(self):
        history = bd.History(NOW, {})
        payload = {
            "hourly_units": dict.fromkeys(bd.POLLUTANTS, "µg/m³"),
            "latitude": 6.45,
            "longitude": 3.39,
            "hourly": {"time": ["2026-12-27T12:00"]},
        }
        bd.check_payload(payload, 6.45, 3.39, history)
        payload["hourly"]["time"] = ["2026-12-27T13:00"]
        with self.assertRaisesRegex(ValueError, "unexpected last hour"):
            bd.check_payload(payload, 6.45, 3.39, history)


if __name__ == "__main__":
    unittest.main()
