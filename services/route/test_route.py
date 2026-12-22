from app.main import Point, haversine

def test_haversine_same_point():
    p=Point(lat=28.6,lng=77.2)
    assert haversine(p,p)==0

def test_haversine_delhi_to_mumbai_is_reasonable():
    a=Point(lat=28.6139,lng=77.2090); b=Point(lat=19.0760,lng=72.8777)
    assert 1100 < haversine(a,b) < 1200
