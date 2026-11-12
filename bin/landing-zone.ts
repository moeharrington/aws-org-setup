#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { landingZoneConfig } from '../config/landing-zone';
import { buildLandingZone } from '../lib/landing-zone';

const app = new App();
buildLandingZone(app, landingZoneConfig);
