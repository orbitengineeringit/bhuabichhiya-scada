import React, { useState, useEffect, useCallback } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Download, CheckCircle, Clock, Shield } from 'lucide-react';
import { toast } from 'sonner';
import { format } from 'date-fns';
import { logError } from '@/lib/errorLogger';
import { fetchAndDecompressArchiveText } from '@/lib/coldArchive';

interface DataExport {
  id: string;
  period_start: string;
  period_end: string;
  file_path: string;
  record_count: number;
  export_type?: string;
  compression?: string;
  compressed_bytes?: number | null;
  email_sent: boolean;
  downloaded: boolean;
  cleanup_done: boolean;
  status: string;
  created_at: string;
}

const DataExportSettings: React.FC = () => {
  const [exports, setExports] = useState<DataExport[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    try {
      const { data, error } = await supabase
        .from('data_exports')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(60);

      if (error) throw error;
      if (data) {
        setExports(data as unknown as DataExport[]);
      }
    } catch (error) {
      logError('DataExport.loadData', error);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const downloadExport = async (exp: DataExport) => {
    try {
      const action = exp.export_type === 'raw_monthly' ? 'get_archive_url' : 'get_download_url';
      const { data, error } = await supabase.functions.invoke('export-historian-data', {
        body: { action, filePath: exp.file_path },
      });

      if (error) throw error;
      if (data?.downloadUrl) {
        if (exp.compression === 'gzip' || exp.file_path.endsWith('.gz')) {
          const csvText = await fetchAndDecompressArchiveText(data.downloadUrl, exp.compression);
          const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
          const blobUrl = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = blobUrl;
          const baseName = exp.file_path.split('/').pop() || 'scada_archive.csv';
          link.download = baseName.replace(/\.gz$/i, '');
          document.body.appendChild(link);
          link.click();
          link.remove();
          URL.revokeObjectURL(blobUrl);
        } else {
          window.open(data.downloadUrl, '_blank');
        }

        if (exp.export_type !== 'raw_monthly') {
          await supabase.functions.invoke('export-historian-data', {
            body: { action: 'mark_downloaded', exportId: exp.id },
          });
        }

        toast.success('Download started — CSV ready');
        loadData();
      } else {
        toast.error('Download link not available');
      }
    } catch (error) {
      logError('DataExport.download', error);
      toast.error('Failed to get download link');
    }
  };

  const getStatusBadge = (exp: DataExport) => {
    if (exp.export_type === 'raw_monthly' || exp.status === 'archived') {
      return <Badge className="bg-primary/20 text-primary border-primary/30 font-medium"><Shield className="h-3 w-3 mr-1" />Cold Archive</Badge>;
    }
    if (exp.cleanup_done) {
      return <Badge className="bg-success/20 text-success border-success/30 font-medium"><CheckCircle className="h-3 w-3 mr-1" />Cleaned</Badge>;
    }
    const isExpired = new Date(exp.period_end).getTime() < Date.now() - 3 * 365 * 24 * 60 * 60 * 1000;
    if (exp.status === 'cleaned' || isExpired) {
      return <Badge className="bg-warning/20 text-warning border-warning/30 font-medium"><Clock className="h-3 w-3 mr-1" />Pending Cleanup</Badge>;
    }
    return <Badge className="bg-primary/20 text-primary border-primary/30 font-medium"><Shield className="h-3 w-3 mr-1" />Retained</Badge>;
  };

  return (
    <div className="space-y-6">
      {/* Data Retention Policy */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <Shield className="h-5 w-5 text-success" />
            Data Retention Policy
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="p-4 rounded-lg bg-primary/5 border border-primary/20">
              <h4 className="font-semibold text-sm text-primary mb-1">Raw 5-Min Data</h4>
              <p className="text-xs text-muted-foreground">Kept live in database for <strong>60 days</strong>, then automatically gzip-archived into Storage before DB pruning</p>
            </div>
            <div className="p-4 rounded-lg bg-success/5 border border-success/20">
              <h4 className="font-semibold text-sm text-success mb-1">Hourly Aggregates</h4>
              <p className="text-xs text-muted-foreground">Preserved live in database for <strong>3 years</strong> for fast charts, plus exported quarterly as CSV reports</p>
            </div>
            <div className="p-4 rounded-lg bg-warning/5 border border-warning/20">
              <h4 className="font-semibold text-sm text-warning mb-1">Permanent Cold Archive</h4>
              <p className="text-xs text-muted-foreground"><strong>Archive-Before-Delete</strong> — Monthly compressed archives (`.csv.gz`) stay accessible forever in History & Exports</p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Export History */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg">
            <Download className="h-5 w-5 text-primary" />
            Export History
          </CardTitle>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <p className="text-center text-muted-foreground py-8">Loading...</p>
          ) : exports.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground">
              <Download className="h-10 w-10 mx-auto mb-3 opacity-30" />
              <p className="font-medium">No exports yet</p>
              <p className="text-sm">First auto-export will run after 3 months of data collection</p>
            </div>
          ) : (
            <div className="overflow-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Period</TableHead>
                    <TableHead>Records</TableHead>
                    <TableHead>Email Status</TableHead>
                    <TableHead>DB Status</TableHead>
                    <TableHead>Export Date</TableHead>
                    <TableHead className="w-[50px]"></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {exports.map((exp) => {
                    return (
                      <TableRow key={exp.id}>
                        <TableCell className="font-mono text-xs">
                          {format(new Date(exp.period_start), 'dd/MM/yy')} — {format(new Date(exp.period_end), 'dd/MM/yy')}
                        </TableCell>
                        <TableCell className="font-bold">{exp.record_count?.toLocaleString() || '0'}</TableCell>
                        <TableCell>
                          {exp.export_type === 'raw_monthly' ? (
                            <Badge variant="outline" className="font-medium text-muted-foreground">
                              {exp.compressed_bytes ? `${Math.max(1, Math.round(exp.compressed_bytes / 1024))} KB gz` : 'Storage'}
                            </Badge>
                          ) : exp.email_sent ? (
                            <Badge className="bg-success/20 text-success border-success/30 font-medium">Sent</Badge>
                          ) : (
                            <Badge className="bg-warning/20 text-warning border-warning/30 font-medium">Pending</Badge>
                          )}
                        </TableCell>
                        <TableCell>{getStatusBadge(exp)}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {format(new Date(exp.created_at), 'dd/MM/yy HH:mm')}
                        </TableCell>
                        <TableCell>
                          {!exp.cleanup_done && exp.file_path && (
                            <Button size="sm" variant="ghost" onClick={() => downloadExport(exp)} className="h-8 w-8 p-0">
                              <Download className="h-4 w-4" />
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};

export default DataExportSettings;
