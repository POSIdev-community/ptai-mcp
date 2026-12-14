/* tslint:disable */
/* eslint-disable */
/**
 * AIE 6.5.0 endpoints added or relocated relative to the 6.3.0 client.
 * Matches AI.Api.Client Swagger v6.5.0 using the shared BaseAPI runtime.
 */

import * as runtime from '../aie-v63/src/runtime.js';
import type { ChangeHistoryRowModel, VulnerabilityFullModel } from '../aie-v63/src/models/index.js';

export interface ApiProjectsProjectIdScanResultsScanResultIdIssuesIssueIdGetRequest {
    projectId: string;
    scanResultId: string;
    issueId: string;
}

export interface ApiHistoryProjectsProjectIdGetRequest {
    projectId: string;
    entityId?: string;
}

export class ProjectsV65Api extends runtime.BaseAPI {

    async apiProjectsProjectIdScanResultsScanResultIdIssuesIssueIdGetRaw(
        requestParameters: ApiProjectsProjectIdScanResultsScanResultIdIssuesIssueIdGetRequest,
        initOverrides?: RequestInit | runtime.InitOverrideFunction,
    ): Promise<runtime.ApiResponse<VulnerabilityFullModel>> {
        if (requestParameters.projectId === null || requestParameters.projectId === undefined) {
            throw new runtime.RequiredError(
                'projectId',
                'Required parameter requestParameters.projectId was null or undefined when calling apiProjectsProjectIdScanResultsScanResultIdIssuesIssueIdGet.',
            );
        }

        if (requestParameters.scanResultId === null || requestParameters.scanResultId === undefined) {
            throw new runtime.RequiredError(
                'scanResultId',
                'Required parameter requestParameters.scanResultId was null or undefined when calling apiProjectsProjectIdScanResultsScanResultIdIssuesIssueIdGet.',
            );
        }

        if (requestParameters.issueId === null || requestParameters.issueId === undefined) {
            throw new runtime.RequiredError(
                'issueId',
                'Required parameter requestParameters.issueId was null or undefined when calling apiProjectsProjectIdScanResultsScanResultIdIssuesIssueIdGet.',
            );
        }

        const queryParameters: any = {};
        const headerParameters: runtime.HTTPHeaders = {};

        if (this.configuration && this.configuration.apiKey) {
            headerParameters['Authorization'] = this.configuration.apiKey('Authorization');
        }

        const response = await this.request(
            {
                path: `/api/projects/{projectId}/scanResults/{scanResultId}/issues/{issueId}`
                    .replace(`{${'projectId'}}`, encodeURIComponent(String(requestParameters.projectId)))
                    .replace(`{${'scanResultId'}}`, encodeURIComponent(String(requestParameters.scanResultId)))
                    .replace(`{${'issueId'}}`, encodeURIComponent(String(requestParameters.issueId))),
                method: 'GET',
                headers: headerParameters,
                query: queryParameters,
            },
            initOverrides,
        );

        return new runtime.JSONApiResponse(response);
    }
}

export class ChangeHistoryV65Api extends runtime.BaseAPI {

    async apiHistoryProjectsProjectIdGetRaw(
        requestParameters: ApiHistoryProjectsProjectIdGetRequest,
        initOverrides?: RequestInit | runtime.InitOverrideFunction,
    ): Promise<runtime.ApiResponse<Array<ChangeHistoryRowModel>>> {
        if (requestParameters.projectId === null || requestParameters.projectId === undefined) {
            throw new runtime.RequiredError(
                'projectId',
                'Required parameter requestParameters.projectId was null or undefined when calling apiHistoryProjectsProjectIdGet.',
            );
        }

        const queryParameters: any = {};

        if (requestParameters.entityId !== undefined) {
            queryParameters['entityId'] = requestParameters.entityId;
        }

        const headerParameters: runtime.HTTPHeaders = {};

        if (this.configuration && this.configuration.apiKey) {
            headerParameters['Authorization'] = this.configuration.apiKey('Authorization');
        }

        const response = await this.request(
            {
                path: `/api/history/projects/{projectId}`.replace(
                    `{${'projectId'}}`,
                    encodeURIComponent(String(requestParameters.projectId)),
                ),
                method: 'GET',
                headers: headerParameters,
                query: queryParameters,
            },
            initOverrides,
        );

        return new runtime.JSONApiResponse(response);
    }
}
