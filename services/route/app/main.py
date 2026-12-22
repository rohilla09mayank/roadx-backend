import os, math
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
import httpx
app=FastAPI(title='ROADX Route Intelligence',version='1.0.0')
class Point(BaseModel): lat:float=Field(ge=-90,le=90); lng:float=Field(ge=-180,le=180)
class EstimateRequest(BaseModel): points:list[Point]=Field(min_length=2,max_length=1000); mode:str='motorcycle'
def haversine(a,b):
    r=6371.0088; p1,p2=math.radians(a.lat),math.radians(b.lat); dp=math.radians(b.lat-a.lat); dl=math.radians(b.lng-a.lng)
    x=math.sin(dp/2)**2+math.cos(p1)*math.cos(p2)*math.sin(dl/2)**2
    return 2*r*math.asin(math.sqrt(x))
@app.get('/health')
def health(): return {'service':'route','status':'ok','provider':'google_maps' if os.getenv('GOOGLE_MAPS_API_KEY') else 'haversine_fallback'}
@app.post('/estimate')
async def estimate(req:EstimateRequest):
    if os.getenv('GOOGLE_MAPS_API_KEY'):
        # Add Google Routes API adapter after key, project billing and field-mask policies are configured.
        raise HTTPException(501,'Google Routes API adapter requires project-specific configuration; straight-line fallback is available at /estimate/approximate')
    return {'mode':'approximate_straight_line','distanceKm':round(sum(haversine(a,b) for a,b in zip(req.points,req.points[1:])),2),'warning':'Not a road distance, route or navigation instruction. Configure Google Routes API for real routing.'}
