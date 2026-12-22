import os
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
import httpx
app=FastAPI(title='ROADX AI Service',version='1.0.0')
class PlanRequest(BaseModel): origin:str; destination:str; days:int=Field(default=1,ge=1,le=30); riding_style:str='balanced'; preferences:dict={}
class CopilotRequest(BaseModel): message:str=Field(min_length=1,max_length=4000); context:dict={}
@app.get('/health')
def health(): return {'service':'ai','status':'ok','provider':os.getenv('LLM_PROVIDER','mock')}
@app.post('/plan')
async def plan(req:PlanRequest):
    # Provider adapter boundary. No fabricated live route, weather or place claims.
    if os.getenv('LLM_PROVIDER','mock')=='mock':
        return {'mode':'template','draft':True,'origin':req.origin,'destination':req.destination,'days':req.days,'recommendations':['Confirm route conditions with current trusted sources','Plan fuel and rest stops using a configured maps provider','Share the itinerary with your group'],'limitations':['Live Google Maps, weather and place data are not connected','AI provider credentials are not configured']}
    key=os.getenv('OPENAI_API_KEY')
    if not key: raise HTTPException(503,'LLM provider key is not configured')
    raise HTTPException(501,'Configure a provider adapter for the selected LLM provider')
@app.post('/copilot')
async def copilot(req:CopilotRequest):
    if os.getenv('LLM_PROVIDER','mock')=='mock': return {'mode':'mock','answer':'AI provider is not configured. I can accept context and requests, but cannot provide live or safety-critical guidance yet.','safety':'Do not rely on this endpoint for emergency or riding decisions.'}
    raise HTTPException(501,'LLM adapter not implemented for selected provider')
