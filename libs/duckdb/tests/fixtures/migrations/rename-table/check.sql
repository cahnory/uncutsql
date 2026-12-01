SELECT error('Renamed lost rows') WHERE (SELECT sum(a + b) FROM app."Renamed") <> 30;
SELECT error('the view does not read the renamed table') WHERE (SELECT sum(a) FROM app.v) <> 30;
SELECT error('u2 lost rows') WHERE (SELECT count(*) FROM u2) <> 2;
