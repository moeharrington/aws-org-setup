#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { agentCoreConfig } from '../config/agentcore';
import { landingZoneConfig } from '../config/landing-zone';
import { buildLandingZone } from '../lib/landing-zone';

const app = new App();
buildLandingZone(app, landingZoneConfig, agentCoreConfig);
