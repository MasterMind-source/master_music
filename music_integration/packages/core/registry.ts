import crypto from 'node:crypto';
export interface Provider {id:string;version:string;discover():Promise<any>;}
export class ProviderRegistry {private providers=new Map<string,Provider>(); register(p:Provider){this.providers.set(p.id,p);return this} async discover(){const all=[];for(const p of this.providers.values()){const capabilities=await p.discover();all.push({provider_id:p.id,version:p.version,capabilities,ttl_seconds:60,fingerprint:crypto.createHash('sha256').update(JSON.stringify(capabilities)).digest('hex')})}return {providers:all,generated_at:new Date().toISOString()}}}
